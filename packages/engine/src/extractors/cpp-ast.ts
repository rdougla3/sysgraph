import path from 'node:path';
import type Parser from 'web-tree-sitter';
import {
  toPosixPath,
  type RawDiInjection,
  type RawDiProducer,
  type RawDiTypeDecl,
  type SocketTransportProtocol,
  type SocketWrapperDecl,
  type WireCodecDecl,
} from '../types.js';
import type { DiscoveredCMakeTopology } from './cmake.js';

export interface CppIncludeDirective {
  specifier: string;
  isSystem: boolean;
}

export interface CppAstSummary {
  cppNamespace?: string;
  includes: CppIncludeDirective[];
  exportedClasses: string[];
  isEntrypoint: boolean;
  entrypointKind?: string;
  isDiProvider: boolean;
  isDiConsumer: boolean;
  diTypes: RawDiTypeDecl[];
  diProducers: RawDiProducer[];
  diInjections: RawDiInjection[];
  declaredCodecs: WireCodecDecl[];
  declaredSocketWrappers: SocketWrapperDecl[];
  socketProtocols: SocketTransportProtocol[];
  directSocketTxTypes: string[];
  directSocketRxTypes: string[];
  calledFunctions: string[];
  resourceLiterals: string[];
}

const CPP_HEADER_EXT_RE = /\.(?:h|hh|hpp|hxx|ipp|inl|cuh)$/i;

export function isCppHeaderPath(relPath: string): boolean {
  return CPP_HEADER_EXT_RE.test(relPath);
}

const CPP_PRIMITIVE_OR_STD_TYPES = new Set([
  'void',
  'bool',
  'char',
  ' char8_t',
  'char16_t',
  'char32_t',
  'wchar_t',
  'short',
  'int',
  'long',
  'float',
  'double',
  'signed',
  'unsigned',
  'size_t',
  'ssize_t',
  'ptrdiff_t',
  'intptr_t',
  'uintptr_t',
  'int8_t',
  'int16_t',
  'int32_t',
  'int64_t',
  'uint8_t',
  'uint16_t',
  'uint32_t',
  'uint64_t',
  'byte',
  'string',
  'wstring',
  'u8string',
  'string_view',
  'path',
  'mutex',
  'recursive_mutex',
  'shared_mutex',
  'condition_variable',
  'thread',
  'jthread',
  'atomic',
  'any',
  'variant',
  'monostate',
  'error_code',
  'exception',
  'runtime_error',
  'logic_error',
  'Impl',
  // Common Eigen / Sophus / Vulkan / FFmpeg value or opaque handle types
  'Vector2f',
  'Vector2d',
  'Vector3f',
  'Vector3d',
  'Vector4f',
  'Vector4d',
  'Matrix3f',
  'Matrix3d',
  'Matrix4f',
  'Matrix4d',
  'Quaternionf',
  'Quaterniond',
  'SO3f',
  'SO3d',
  'SE3f',
  'SE3d',
  'FILE',
]);

const CPP_SMART_PTR_WRAPPERS = new Set([
  'unique_ptr',
  'shared_ptr',
  'weak_ptr',
  'observer_ptr',
  'intrusive_ptr',
  'RefPtr',
  'ComPtr',
]);

const CPP_COLLECTION_WRAPPERS = new Set([
  'vector',
  'list',
  'deque',
  'set',
  'unordered_set',
  'span',
  'SmallVector',
]);

const CPP_RESULT_OR_OPT_WRAPPERS = new Set([
  'optional',
  'expected',
  'StatusOr',
  'Result',
  'Outcome',
]);

const SOCKET_TX_CALLS = new Set([
  'sendto',
  'send',
  'sendmsg',
  'sendmmsg',
  'async_send_to',
  'async_send',
  'async_write',
  'write_some',
  'send_to',
]);

const SOCKET_RX_CALLS = new Set([
  'recvfrom',
  'recv',
  'recvmsg',
  'recvmmsg',
  'async_receive_from',
  'async_receive',
  'async_read',
  'read_some',
  'receive_from',
]);

const PROTOBUF_OR_METHOD_SERIALIZERS = new Set([
  'SerializeToString',
  'SerializeToArray',
  'SerializeAsString',
  'SerializeToOstream',
  'serialize',
  'to_bytes',
  'pack_wire',
]);

const PROTOBUF_OR_METHOD_DESERIALIZERS = new Set([
  'ParseFromArray',
  'ParseFromString',
  'ParseFromIstream',
  'deserialize',
  'from_bytes',
  'unpack_wire',
]);

interface ParsedMethodSig {
  name: string;
  returnTypeRaw: string;
  paramTypesRaw: string[];
  isVirtual: boolean;
  isPureVirtual: boolean;
  isStatic: boolean;
}

/**
 * Single-pass Tree-sitter C/C++ AST extractor covering:
 * - `#include "..."` and `#include <...>` directives
 * - `int main(...)` executable entrypoints
 * - Pure-virtual interfaces (`virtual ... = 0`), abstract/concrete subclasses, and C++ pointer/reference/smart-pointer DI
 * - Wire-struct binary serializers/deserializers & stateful demuxers
 * - POSIX / WinSock / Boost.Asio socket creation & TX/RX wrapper methods
 * - Static resource string-literal references (`.spv`, `.vert`, `.frag`, `.pem`, `.glb`, `.jpg`, etc.)
 */
export function analyzeCppAst(root: Parser.SyntaxNode): CppAstSummary {
  let cppNamespace: string | undefined;
  const includes: CppIncludeDirective[] = [];
  const seenIncludes = new Set<string>();
  const exportedClasses = new Set<string>();
  let isEntrypoint = false;
  let entrypointKind: string | undefined;

  const diTypes: RawDiTypeDecl[] = [];
  const diProducers: RawDiProducer[] = [];
  const diInjections: RawDiInjection[] = [];
  let isDiProvider = false;
  let isDiConsumer = false;

  const declaredCodecs: WireCodecDecl[] = [];
  const seenCodecKeys = new Set<string>();
  const declaredSocketWrappers: SocketWrapperDecl[] = [];
  const socketProtocols = new Set<SocketTransportProtocol>();
  const directSocketTxTypes = new Set<string>();
  const directSocketRxTypes = new Set<string>();
  const calledFunctions = new Set<string>();
  const resourceLiterals = new Set<string>();

  const recordCodec = (decl: WireCodecDecl) => {
    if (!decl.functionName || !decl.wireType || isPrimitiveOrStdCppType(decl.wireType)) return;
    const key = `${decl.ownerType ?? ''}::${decl.functionName}:${decl.direction}:${decl.wireType}`;
    if (!seenCodecKeys.has(key)) {
      seenCodecKeys.add(key);
      declaredCodecs.push(decl);
    }
  };

  const recordInjection = (inj: RawDiInjection | null) => {
    if (!inj || !inj.targetType || isPrimitiveOrStdCppType(inj.targetType)) return;
    diInjections.push(inj);
    isDiConsumer = true;
  };

  // Walk AST for includes, namespaces, classes/structs, functions, calls, and resource literals
  const visitNode = (node: Parser.SyntaxNode, enclosingClass?: string, enclosingNs?: string) => {
    const t = node.type;

    if (t === 'preproc_include') {
      const pathNode = node.childForFieldName('path');
      if (pathNode) {
        const raw = pathNode.text.trim();
        const isSystem = pathNode.type === 'system_lib_string' || raw.startsWith('<');
        const spec = raw.replace(/^[<"]|[>"]$/g, '').trim();
        if (spec && !seenIncludes.has(`${isSystem ? '<' : '"'}${spec}`)) {
          seenIncludes.add(`${isSystem ? '<' : '"'}${spec}`);
          includes.push({ specifier: toPosixPath(spec), isSystem });
        }
      }
      return;
    }

    if (t === 'string_literal' || t === 'raw_string_literal') {
      const str = stripCppStringLiteral(node.text);
      if (str && looksLikeStaticResourceRef(str)) {
        resourceLiterals.add(str);
      }
      return;
    }

    if (t === 'namespace_definition') {
      const nsNameNode = node.childForFieldName('name');
      const nsPiece = nsNameNode?.text?.trim();
      const nextNs = nsPiece
        ? enclosingNs
          ? `${enclosingNs}::${nsPiece}`
          : nsPiece
        : enclosingNs;
      if (nextNs && !cppNamespace) {
        cppNamespace = nextNs;
      }
      const body = node.childForFieldName('body');
      if (body) {
        for (const child of body.namedChildren) {
          visitNode(child, enclosingClass, nextNs);
        }
      }
      return;
    }

    if (t === 'class_specifier' || t === 'struct_specifier') {
      const nameNode = node.childForFieldName('name');
      const rawName = nameNode?.text?.trim();
      const simpleName = rawName ? stripNamespacePrefix(rawName) : undefined;
      const body = node.childForFieldName('body');

      // Forward declaration without body (`struct Impl;`, `class Foo;`)
      if (!body || !simpleName || simpleName === 'Impl') {
        if (body) {
          for (const child of body.namedChildren) {
            visitNode(child, simpleName ?? enclosingClass, enclosingNs);
          }
        }
        return;
      }

      if (!enclosingClass) {
        exportedClasses.add(simpleName);
      }

      const supertypes = extractCppBaseClasses(node);
      const memberMethods: ParsedMethodSig[] = [];
      let hasPureVirtual = false;

      for (const member of body.namedChildren) {
        // Nested class/struct
        if (member.type === 'class_specifier' || member.type === 'struct_specifier') {
          visitNode(member, simpleName, enclosingNs);
          continue;
        }

        const parsedMethod = tryParseCppClassMemberCallable(member, simpleName);
        if (parsedMethod) {
          memberMethods.push(parsedMethod);
          if (parsedMethod.isPureVirtual) {
            hasPureVirtual = true;
          }

          // Constructor or setter/init pointer/reference DI parameters
          const isCtor = parsedMethod.name === simpleName;
          const isSetterOrInit =
            /^(?:set_|register_|attach_|bind_|with_|init|initialize)/i.test(parsedMethod.name);
          if (isCtor || isSetterOrInit) {
            for (const pRaw of parsedMethod.paramTypesRaw) {
              recordInjection(extractCppInjectedContractType(pRaw, /* requireIndirection */ true));
            }
          }

          // Scan inline method body if present (`function_definition`)
          if (member.type === 'function_definition') {
            analyzeCppFunctionBodyAndCalls({
              fnNode: member,
              fnName: parsedMethod.name,
              ownerType: simpleName,
              declaredSocketWrappers,
              socketProtocols,
              directSocketTxTypes,
              directSocketRxTypes,
              calledFunctions,
              resourceLiterals,
            });
          }
          continue;
        }

        // Non-callable data member field (`IOcclusionProvider* occlusion_provider_ = nullptr;`)
        if (member.type === 'field_declaration') {
          const isStatic = /\bstatic\b/.test(
            member.namedChildren.find((c) => c.type === 'storage_class_specifier')?.text ?? '',
          );
          if (!isStatic) {
            const fullFieldType = reconstructCppDeclarationType(member);
            recordInjection(
              extractCppInjectedContractType(fullFieldType, /* requireIndirection */ true),
            );

            // Detect Boost.Asio `udp::socket` / `tcp::socket` member fields
            if (/\budp::socket\b/.test(fullFieldType)) socketProtocols.add('UDP');
            if (/\btcp::socket\b/.test(fullFieldType)) socketProtocols.add('TCP');
          }
        }
      }

      const declKind: RawDiTypeDecl['kind'] = hasPureVirtual ? 'interface' : 'class';
      const candidateProvider = !hasPureVirtual && supertypes.length > 0;
      if (candidateProvider) {
        isDiProvider = true;
      }

      diTypes.push({
        name: simpleName,
        kind: declKind,
        supertypes,
        isDiProvider: candidateProvider,
        qualifiers: [],
      });

      // Check member methods for wire-codec signatures & stateful byte demuxers
      const hasByteIngestMethod = memberMethods.some(
        (m) =>
          m.name !== simpleName &&
          !m.name.startsWith('~') &&
          m.paramTypesRaw.some((pt) => isByteBufferCppType(pt)),
      );

      for (const m of memberMethods) {
        if (m.name === simpleName || m.name.startsWith('~')) continue;

        if (PROTOBUF_OR_METHOD_SERIALIZERS.has(m.name)) {
          recordCodec({
            functionName: m.name,
            wireType: simpleName,
            direction: 'serialize',
            ownerType: simpleName,
          });
          continue;
        }
        if (PROTOBUF_OR_METHOD_DESERIALIZERS.has(m.name)) {
          recordCodec({
            functionName: m.name,
            wireType: simpleName,
            direction: 'deserialize',
            ownerType: simpleName,
          });
          continue;
        }

        const directCodec = classifyFunctionWireCodec(m.name, m.returnTypeRaw, m.paramTypesRaw, simpleName);
        if (directCodec) {
          recordCodec(directCodec);
          continue;
        }

        // Stateful demuxer/decoder class pattern (e.g. `AuSeqKeyedSeiDemuxer`: one method ingests bytes,
        // pairing method `take_pose_for_decoded_au(...) -> std::optional<FramePoseHeader>` emits wire struct)
        if (hasByteIngestMethod) {
          const unwrappedRet = unwrapResultOrOptionalCppType(m.returnTypeRaw);
          if (
            unwrappedRet &&
            !isByteBufferCppType(unwrappedRet) &&
            !isPrimitiveOrStdCppType(unwrappedRet) &&
            unwrappedRet !== simpleName
          ) {
            recordCodec({
              functionName: m.name,
              wireType: unwrappedRet,
              direction: 'deserialize',
              ownerType: simpleName,
            });
          }
        }
      }

      return;
    }

    // Free or out-of-line function/method definition (`int main(...)`, `UdpLinkEmulator::transmit_access_unit(...)`)
    if (t === 'function_definition') {
      const sig = parseCppCallableNode(node);
      if (sig) {
        if (!enclosingClass && !sig.ownerType && sig.name === 'main') {
          isEntrypoint = true;
          entrypointKind = 'cpp-main';
        }

        // Out-of-line constructor DI check (`Foo::Foo(const IBar& bar)`)
        if (sig.ownerType && sig.name === sig.ownerType) {
          for (const pRaw of sig.paramTypesRaw) {
            recordInjection(extractCppInjectedContractType(pRaw, /* requireIndirection */ true));
          }
        }

        const codec = classifyFunctionWireCodec(
          sig.name,
          sig.returnTypeRaw,
          sig.paramTypesRaw,
          sig.ownerType ?? enclosingClass,
        );
        if (codec) recordCodec(codec);

        analyzeCppFunctionBodyAndCalls({
          fnNode: node,
          fnName: sig.name,
          ownerType: sig.ownerType ?? enclosingClass,
          declaredSocketWrappers,
          socketProtocols,
          directSocketTxTypes,
          directSocketRxTypes,
          calledFunctions,
          resourceLiterals,
        });
      }
      return;
    }

    // Top-level / namespace function prototype (`declaration` with `function_declarator`, e.g. in `.hpp` headers)
    if (t === 'declaration') {
      const sig = parseCppCallableNode(node);
      if (sig) {
        const codec = classifyFunctionWireCodec(
          sig.name,
          sig.returnTypeRaw,
          sig.paramTypesRaw,
          sig.ownerType ?? enclosingClass,
        );
        if (codec) recordCodec(codec);
      }
    }

    for (const child of node.namedChildren) {
      visitNode(child, enclosingClass, enclosingNs);
    }
  };

  visitNode(root);

  return {
    cppNamespace,
    includes,
    exportedClasses: Array.from(exportedClasses),
    isEntrypoint,
    entrypointKind,
    isDiProvider,
    isDiConsumer,
    diTypes,
    diProducers,
    diInjections,
    declaredCodecs,
    declaredSocketWrappers,
    socketProtocols: Array.from(socketProtocols),
    directSocketTxTypes: Array.from(directSocketTxTypes),
    directSocketRxTypes: Array.from(directSocketRxTypes),
    calledFunctions: Array.from(calledFunctions),
    resourceLiterals: Array.from(resourceLiterals),
  };
}

/**
 * Resolves C/C++ `#include "..."` and `#include <...>` directives using:
 * 1. Including file's own directory (for `"..."` relative includes),
 * 2. Owning CMake target's transitive `PUBLIC`/`INTERFACE`/`PRIVATE` include directories,
 * 3. Standard fallback roots (`""`, `"include"`, `"src"`) + unambiguous repo suffix match for non-CMake C++ projects.
 */
export function resolveCppIncludesForFile(params: {
  importerRelPath: string;
  includes: ReadonlyArray<CppIncludeDirective>;
  knownCodeFiles: ReadonlyMap<string, unknown>;
  cmake?: DiscoveredCMakeTopology;
}): string[] {
  const { importerRelPath, includes, knownCodeFiles, cmake } = params;
  const resolved = new Set<string>();
  const importerDir = path.posix.dirname(importerRelPath);
  const normImporterDir = importerDir === '.' ? '' : importerDir;

  // Locate owning CMake target for this source/header file
  let owningTarget = cmake?.targetBySourceRelPath.get(importerRelPath);
  if (!owningTarget && cmake) {
    let bestDirLen = -1;
    for (const tgt of cmake.targetsByName.values()) {
      if (
        tgt.dirRelPath &&
        (importerRelPath === tgt.dirRelPath || importerRelPath.startsWith(`${tgt.dirRelPath}/`)) &&
        tgt.dirRelPath.length > bestDirLen
      ) {
        owningTarget = tgt;
        bestDirLen = tgt.dirRelPath.length;
      }
    }
  }

  // Pre-build suffix index lazily only if fallback lookup is needed
  let byBasename: Map<string, string[]> | null = null;
  const getByBasename = () => {
    if (!byBasename) {
      byBasename = new Map<string, string[]>();
      for (const rel of knownCodeFiles.keys()) {
        const base = path.posix.basename(rel);
        const list = byBasename.get(base) ?? [];
        list.push(rel);
        byBasename.set(base, list);
      }
    }
    return byBasename;
  };

  for (const inc of includes) {
    const spec = inc.specifier;
    if (!spec) continue;

    let hit: string | undefined;

    // 1. Relative to importer's directory (standard C preprocessor behavior for `#include "..."`)
    if (!inc.isSystem) {
      const localCand = path.posix.normalize(
        normImporterDir ? `${normImporterDir}/${spec}` : spec,
      );
      if (knownCodeFiles.has(localCand)) {
        hit = localCand;
      }
    }

    // 2. Owning CMake target's transitive include directories
    if (!hit && owningTarget) {
      for (const incDir of owningTarget.effectiveIncludeDirs) {
        const cand = path.posix.normalize(incDir ? `${incDir}/${spec}` : spec);
        if (knownCodeFiles.has(cand)) {
          hit = cand;
          break;
        }
      }
    }

    // 3. Common project include roots (`""`, `"include"`, `"src"`)
    if (!hit) {
      for (const rootPrefix of ['', 'include', 'src']) {
        const cand = path.posix.normalize(rootPrefix ? `${rootPrefix}/${spec}` : spec);
        if (knownCodeFiles.has(cand)) {
          hit = cand;
          break;
        }
      }
    }

    // 4. Unambiguous workspace header suffix match (for non-CMake Makefile/Meson/Bazel repos or headers included via transitive target)
    if (!hit && (!inc.isSystem || spec.includes('/'))) {
      const base = path.posix.basename(spec);
      const cands = (getByBasename().get(base) ?? []).filter(
        (rel) => rel === spec || rel.endsWith(`/${spec}`),
      );
      if (cands.length === 1) {
        hit = cands[0];
      }
    }

    if (hit && hit !== importerRelPath) {
      resolved.add(hit);
    }
  }

  return Array.from(resolved);
}

// ============================================================================
// Internal C++ AST Helpers
// ============================================================================

function extractCppBaseClasses(classNode: Parser.SyntaxNode): string[] {
  const out = new Set<string>();
  const baseClause = classNode.namedChildren.find((c) => c.type === 'base_class_clause');
  if (!baseClause) return [];

  for (const child of baseClause.namedChildren) {
    if (child.type === 'access_specifier' || child.type === 'virtual') continue;
    const clean = extractSimpleCppTypeName(child.text);
    if (clean && !isPrimitiveOrStdCppType(clean)) {
      out.add(clean);
    }
  }
  return Array.from(out);
}

function tryParseCppClassMemberCallable(
  member: Parser.SyntaxNode,
  enclosingClassName: string,
): ParsedMethodSig | null {
  if (
    member.type !== 'field_declaration' &&
    member.type !== 'function_definition' &&
    member.type !== 'declaration'
  ) {
    return null;
  }

  const fnDecl = findDirectFunctionDeclarator(member);
  if (!fnDecl) return null;

  const declNameNode = fnDecl.childForFieldName('declarator');
  const rawName = declNameNode?.text?.trim() ?? '';
  const name = stripNamespacePrefix(rawName);
  if (!name) return null;

  const typeNode = member.childForFieldName('type');
  const returnTypeRaw = typeNode?.text?.trim() ?? (name === enclosingClassName ? '' : 'void');

  const paramsNode = fnDecl.childForFieldName('parameters');
  const paramTypesRaw = extractCppParamTypes(paramsNode);

  const hasVirtualToken = member.children.some(
    (c) => c.type === 'virtual' || (c.type === 'virtual_specifier' && c.text === 'virtual'),
  );
  const defaultVal = member.childForFieldName('default_value');
  const isPureVirtual =
    (hasVirtualToken && defaultVal?.text?.trim() === '0') ||
    (hasVirtualToken && /=\s*0\s*;?\s*$/.test(member.text));
  const isStatic = member.children.some(
    (c) => c.type === 'storage_class_specifier' && c.text.trim() === 'static',
  );

  return {
    name,
    returnTypeRaw,
    paramTypesRaw,
    isVirtual: hasVirtualToken,
    isPureVirtual,
    isStatic,
  };
}

function parseCppCallableNode(
  node: Parser.SyntaxNode,
): { name: string; ownerType?: string; returnTypeRaw: string; paramTypesRaw: string[] } | null {
  const fnDecl = findDirectFunctionDeclarator(node);
  if (!fnDecl) return null;

  const declNameNode = fnDecl.childForFieldName('declarator');
  const rawName = declNameNode?.text?.trim() ?? '';
  if (!rawName) return null;

  let name = rawName;
  let ownerType: string | undefined;
  if (rawName.includes('::')) {
    const parts = rawName.split('::').map((p) => p.trim()).filter(Boolean);
    name = parts[parts.length - 1] ?? rawName;
    if (parts.length >= 2) {
      ownerType = parts[parts.length - 2]?.replace(/<.*$/, '');
    }
  }

  const returnTypeRaw = node.childForFieldName('type')?.text?.trim() ?? '';
  const paramTypesRaw = extractCppParamTypes(fnDecl.childForFieldName('parameters'));

  return { name, ownerType, returnTypeRaw, paramTypesRaw };
}

function findDirectFunctionDeclarator(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  const stack: Parser.SyntaxNode[] = [];
  const directDecl = node.childForFieldName('declarator');
  if (directDecl) stack.push(directDecl);
  else {
    for (const c of node.namedChildren) {
      if (
        c.type === 'function_declarator' ||
        c.type === 'pointer_declarator' ||
        c.type === 'reference_declarator' ||
        c.type === 'init_declarator'
      ) {
        stack.push(c);
      }
    }
  }

  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.type === 'function_declarator') return cur;
    if (
      cur.type === 'compound_statement' ||
      cur.type === 'field_declaration_list' ||
      cur.type === 'parameter_list'
    ) {
      continue;
    }
    const sub = cur.childForFieldName('declarator');
    if (sub) stack.push(sub);
  }
  return null;
}

function extractCppParamTypes(paramsNode: Parser.SyntaxNode | null): string[] {
  if (!paramsNode) return [];
  const out: string[] = [];
  for (const child of paramsNode.namedChildren) {
    if (
      child.type === 'parameter_declaration' ||
      child.type === 'optional_parameter_declaration'
    ) {
      const fullType = reconstructCppDeclarationType(child);
      if (fullType) out.push(fullType);
    }
  }
  return out;
}

function reconstructCppDeclarationType(declNode: Parser.SyntaxNode): string {
  const typeNode = declNode.childForFieldName('type');
  if (!typeNode) return '';
  const isConst = declNode.children.some(
    (c) => c.type === 'type_qualifier' && c.text.trim() === 'const',
  );
  const decl = declNode.childForFieldName('declarator');
  let suffix = '';
  if (decl) {
    if (decl.type === 'pointer_declarator' || decl.text.trimStart().startsWith('*')) {
      suffix = '*';
    } else if (decl.type === 'reference_declarator' || decl.text.trimStart().startsWith('&')) {
      suffix = '&';
    }
  }
  return `${isConst ? 'const ' : ''}${typeNode.text.trim()}${suffix}`;
}

function extractCppInjectedContractType(
  rawType: string,
  requireIndirection: boolean,
): RawDiInjection | null {
  let clean = rawType.replace(/\b(?:const|volatile|mutable|struct|class|typename)\b/g, '').trim();
  if (!clean) return null;

  const hasPtrOrRef = clean.endsWith('*') || clean.endsWith('&');
  clean = clean.replace(/[*&]+$/, '').trim();

  let isCollection = false;
  let hasSmartPtr = false;

  // Unwrap outer collection (`std::vector<std::shared_ptr<IFoo>>` or `std::vector<IFoo*>`)
  const outerTpl = parseOuterTemplate(clean);
  if (outerTpl && CPP_COLLECTION_WRAPPERS.has(outerTpl.baseSimple)) {
    isCollection = true;
    clean = outerTpl.firstArg.trim();
    if (clean.endsWith('*') || clean.endsWith('&')) {
      hasSmartPtr = true;
      clean = clean.replace(/[*&]+$/, '').trim();
    }
  }

  // Unwrap smart pointer (`std::unique_ptr<IFoo>`, `std::shared_ptr<IFoo>`)
  const ptrTpl = parseOuterTemplate(clean);
  if (ptrTpl && CPP_SMART_PTR_WRAPPERS.has(ptrTpl.baseSimple)) {
    hasSmartPtr = true;
    clean = ptrTpl.firstArg.replace(/[*&]+$/, '').trim();
  }

  if (requireIndirection && !hasPtrOrRef && !hasSmartPtr) {
    return null;
  }

  const targetType = extractSimpleCppTypeName(clean);
  if (!targetType || isPrimitiveOrStdCppType(targetType)) return null;

  return {
    targetType,
    isCollection: isCollection || undefined,
  };
}

function classifyFunctionWireCodec(
  fnName: string,
  returnTypeRaw: string,
  paramTypesRaw: string[],
  ownerType?: string,
): WireCodecDecl | null {
  if (!fnName) return null;

  const unwrappedRet = unwrapResultOrOptionalCppType(returnTypeRaw);
  const retIsBytes = isByteBufferCppType(unwrappedRet);

  const byteParams: string[] = [];
  const structParams: string[] = [];
  for (const p of paramTypesRaw) {
    if (isByteBufferCppType(p)) {
      byteParams.push(p);
    } else {
      const simple = extractSimpleCppTypeName(p);
      if (simple && !isPrimitiveOrStdCppType(simple)) {
        structParams.push(simple);
      }
    }
  }

  // 1. `(const WireStruct&, ...) -> ByteBuffer | optional<ByteBuffer>`
  if (retIsBytes && structParams.length >= 1 && byteParams.length === 0) {
    return {
      functionName: fnName,
      wireType: structParams[0]!,
      direction: 'serialize',
      ownerType,
    };
  }

  // 2. `(ByteBuffer, ...) -> WireStruct | optional<WireStruct>`
  if (
    !retIsBytes &&
    unwrappedRet &&
    !isPrimitiveOrStdCppType(unwrappedRet) &&
    byteParams.length >= 1
  ) {
    return {
      functionName: fnName,
      wireType: unwrappedRet,
      direction: 'deserialize',
      ownerType,
    };
  }

  // 3. Out-parameter style: `bool serialize_*(const WireStruct&, ByteBufferOut)` or `bool deserialize_*(ByteBufferIn, WireStruct* out)`
  if (structParams.length === 1 && byteParams.length >= 1) {
    if (/^(?:serialize|pack|encode|marshal|write_wire|to_bytes)/i.test(fnName)) {
      return {
        functionName: fnName,
        wireType: structParams[0]!,
        direction: 'serialize',
        ownerType,
      };
    }
    if (/^(?:deserialize|unpack|decode|unmarshal|parse|extract|from_bytes)/i.test(fnName)) {
      return {
        functionName: fnName,
        wireType: structParams[0]!,
        direction: 'deserialize',
        ownerType,
      };
    }
  }

  return null;
}

function analyzeCppFunctionBodyAndCalls(params: {
  fnNode: Parser.SyntaxNode;
  fnName: string;
  ownerType?: string;
  declaredSocketWrappers: SocketWrapperDecl[];
  socketProtocols: Set<SocketTransportProtocol>;
  directSocketTxTypes: Set<string>;
  directSocketRxTypes: Set<string>;
  calledFunctions: Set<string>;
  resourceLiterals: Set<string>;
}): void {
  const {
    fnNode,
    fnName,
    ownerType,
    declaredSocketWrappers,
    socketProtocols,
    directSocketTxTypes,
    directSocketRxTypes,
    calledFunctions,
    resourceLiterals,
  } = params;

  const body = fnNode.childForFieldName('body');
  if (!body) return;

  let hasSocketTx = false;
  let hasSocketRx = false;
  let localProtocol: SocketTransportProtocol | undefined;
  let hasMemcpyOrReinterpret = false;
  const sizeofTypes = new Set<string>();
  const localStructTypes = new Set<string>();

  const stack: Parser.SyntaxNode[] = [body];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const t = cur.type;

    if (t === 'string_literal' || t === 'raw_string_literal') {
      const str = stripCppStringLiteral(cur.text);
      if (str && looksLikeStaticResourceRef(str)) {
        resourceLiterals.add(str);
      }
      continue;
    }

    if (t === 'declaration') {
      const declType = cur.childForFieldName('type')?.text?.trim();
      if (declType) {
        if (/\budp::socket\b/.test(declType)) {
          socketProtocols.add('UDP');
          localProtocol = 'UDP';
        } else if (/\btcp::socket\b/.test(declType)) {
          socketProtocols.add('TCP');
          localProtocol = 'TCP';
        } else {
          const simple = extractSimpleCppTypeName(declType);
          if (simple && !isPrimitiveOrStdCppType(simple) && !isByteBufferCppType(declType)) {
            localStructTypes.add(simple);
          }
        }
      }
    } else if (t === 'sizeof_expression') {
      const innerText = cur.text.replace(/^sizeof\s*\(?/, '').replace(/\)\s*$/, '').trim();
      const simple = extractSimpleCppTypeName(innerText);
      if (simple && /^[A-Z]/.test(simple) && !isPrimitiveOrStdCppType(simple)) {
        sizeofTypes.add(simple);
      }
    } else if (t === 'call_expression') {
      const fnExpr = cur.childForFieldName('function');
      const simpleCall = extractCalledFunctionSimpleName(fnExpr);
      if (simpleCall) {
        calledFunctions.add(simpleCall);

        if (simpleCall === 'socket') {
          const argsText = cur.childForFieldName('arguments')?.text ?? '';
          const proto = classifyPosixSocketArgs(argsText);
          socketProtocols.add(proto);
          localProtocol = proto;
        } else if (SOCKET_TX_CALLS.has(simpleCall)) {
          hasSocketTx = true;
        } else if (SOCKET_RX_CALLS.has(simpleCall)) {
          hasSocketRx = true;
        } else if (simpleCall === 'memcpy' || simpleCall === 'reinterpret_cast') {
          hasMemcpyOrReinterpret = true;
        }
      }
    }

    for (let i = cur.namedChildCount - 1; i >= 0; i--) {
      const c = cur.namedChild(i);
      if (c) stack.push(c);
    }
  }

  if (hasSocketTx || hasSocketRx) {
    const proto: SocketTransportProtocol =
      localProtocol ??
      (socketProtocols.has('UDP')
        ? 'UDP'
        : socketProtocols.has('TCP')
          ? 'TCP'
          : 'SOCKET');

    // Structs explicitly sized or copied inside a socket TX/RX function
    const wireStructs = new Set<string>();
    for (const st of sizeofTypes) {
      if (!st.startsWith('sockaddr')) wireStructs.add(st);
    }
    if (hasMemcpyOrReinterpret && wireStructs.size === 0) {
      for (const lt of localStructTypes) {
        if (!lt.startsWith('sockaddr')) wireStructs.add(lt);
      }
    }

    const directList = Array.from(wireStructs);
    if (hasSocketTx) {
      for (const wt of directList) directSocketTxTypes.add(wt);
      declaredSocketWrappers.push({
        functionName: fnName,
        direction: 'tx',
        protocol: proto,
        ownerType,
        directWireTypes: directList,
      });
    }
    if (hasSocketRx) {
      for (const wt of directList) directSocketRxTypes.add(wt);
      declaredSocketWrappers.push({
        functionName: fnName,
        direction: 'rx',
        protocol: proto,
        ownerType,
        directWireTypes: directList,
      });
    }
  }
}

function classifyPosixSocketArgs(argsText: string): SocketTransportProtocol {
  if (/\bSOCK_DGRAM\b|\bIPPROTO_UDP\b/.test(argsText)) return 'UDP';
  if (/\bAF_UNIX\b|\bAF_LOCAL\b/.test(argsText)) return 'UNIX';
  if (/\bSOCK_STREAM\b|\bIPPROTO_TCP\b/.test(argsText)) return 'TCP';
  if (/\bSOCK_RAW\b|\bAF_PACKET\b/.test(argsText)) return 'RAW';
  return 'SOCKET';
}

function extractCalledFunctionSimpleName(fnNode: Parser.SyntaxNode | null): string | null {
  if (!fnNode) return null;
  if (fnNode.type === 'identifier' || fnNode.type === 'field_identifier') {
    return fnNode.text.trim();
  }
  if (fnNode.type === 'field_expression') {
    const field = fnNode.childForFieldName('field');
    return field ? extractCalledFunctionSimpleName(field) : null;
  }
  if (fnNode.type === 'qualified_identifier' || fnNode.type === 'template_function') {
    const raw = fnNode.text.replace(/<.*$/, '').trim();
    return stripNamespacePrefix(raw);
  }
  return null;
}

function isByteBufferCppType(rawType: string): boolean {
  const clean = rawType.replace(/\b(?:const|volatile|struct|class)\b/g, '').trim();
  if (!clean) return false;

  // Raw byte pointers: `uint8_t*`, `std::uint8_t*`, `std::byte*`, `void*`
  if (/^(?:std::)?(?:u?int8_t|byte|unsigned\s+char|void)\s*\*/.test(clean)) {
    return true;
  }

  const tpl = parseOuterTemplate(clean.replace(/[*&]+$/, '').trim());
  if (!tpl) return false;

  if (
    tpl.baseSimple === 'span' ||
    tpl.baseSimple === 'vector' ||
    tpl.baseSimple === 'array' ||
    tpl.baseSimple === 'SmallVector'
  ) {
    const elem = tpl.firstArg.replace(/\bconst\b/g, '').trim();
    return /^(?:std::)?(?:u?int8_t|byte|char|unsigned\s+char)$/.test(elem);
  }

  return false;
}

function unwrapResultOrOptionalCppType(rawType: string): string {
  let clean = rawType
    .replace(/\b(?:const|volatile|typename|struct|class)\b/g, '')
    .replace(/[*&]+$/, '')
    .trim();

  const tpl = parseOuterTemplate(clean);
  if (
    tpl &&
    (CPP_RESULT_OR_OPT_WRAPPERS.has(tpl.baseSimple) ||
      CPP_SMART_PTR_WRAPPERS.has(tpl.baseSimple))
  ) {
    clean = tpl.firstArg.trim();
  }

  if (isByteBufferCppType(clean)) {
    return clean;
  }
  return extractSimpleCppTypeName(clean);
}

function parseOuterTemplate(raw: string): { baseSimple: string; firstArg: string } | null {
  const lt = raw.indexOf('<');
  const gt = raw.lastIndexOf('>');
  if (lt <= 0 || gt <= lt) return null;

  const baseSimple = stripNamespacePrefix(raw.slice(0, lt).trim());
  const argsSlice = raw.slice(lt + 1, gt);

  let depth = 0;
  let commaIdx = -1;
  for (let i = 0; i < argsSlice.length; i++) {
    if (argsSlice[i] === '<') depth++;
    else if (argsSlice[i] === '>') depth--;
    else if (argsSlice[i] === ',' && depth === 0) {
      commaIdx = i;
      break;
    }
  }
  const firstArg = (commaIdx >= 0 ? argsSlice.slice(0, commaIdx) : argsSlice).trim();
  return { baseSimple, firstArg };
}

function extractSimpleCppTypeName(rawType: string): string {
  const cleaned = rawType
    .replace(/\b(?:const|volatile|mutable|typename|struct|class|enum|public|protected|private|virtual)\b/g, '')
    .replace(/[*&]+$/, '')
    .trim();
  if (!cleaned) return '';
  const noTpl = cleaned.replace(/<[\s\S]*$/, '').trim();
  const simple = stripNamespacePrefix(noTpl);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(simple) ? simple : '';
}

function stripNamespacePrefix(raw: string): string {
  const idx = raw.lastIndexOf('::');
  return (idx >= 0 ? raw.slice(idx + 2) : raw).trim();
}

function isPrimitiveOrStdCppType(simpleName: string): boolean {
  if (!simpleName || simpleName.length <= 1) return true;
  if (CPP_PRIMITIVE_OR_STD_TYPES.has(simpleName)) return true;
  if (
    CPP_SMART_PTR_WRAPPERS.has(simpleName) ||
    CPP_COLLECTION_WRAPPERS.has(simpleName) ||
    CPP_RESULT_OR_OPT_WRAPPERS.has(simpleName)
  ) {
    return true;
  }
  // Builtin C/POSIX/Vulkan/FFmpeg handles (`VkDevice`, `AVFrame`, `sockaddr_in`, `uint32_t`)
  if (/^(?:u?int\d+_t|float\d+_t|Vk[A-Z]|AV[A-Z]|sockaddr|pthread_|std$)/.test(simpleName)) {
    return true;
  }
  return false;
}

function stripCppStringLiteral(raw: string): string {
  const trimmed = raw.trim();
  // Raw string literal `R"delim(...)delim"`
  const rawMatch = /^(?:u8|u|U|L)?R"([^(]*)\(([\s\S]*)\)\1"$/.exec(trimmed);
  if (rawMatch?.[2] !== undefined) return rawMatch[2];
  return trimmed.replace(/^(?:u8|u|U|L)?"/, '').replace(/"$/, '');
}

export function looksLikeStaticResourceRef(value: string): boolean {
  const s = value.trim();
  if (s.length < 4 || s.length > 220) return false;
  if (/[\r\n\t]/.test(s)) return false;
  if (/^(?:https?|wss?|ftp|file|postgres(?:ql)?|mysql|redis|mongodb|jdbc|mailto|sysgraph):/i.test(s)) {
    return false;
  }
  if (s.includes(' ') || s.includes('%s') || s.includes('%d') || s.includes('{0}')) {
    return false;
  }
  // Strip query/hash suffixes from Vite/Webpack imports (`./shader.vert?raw`)
  const clean = s.split(/[?#]/)[0] ?? '';
  // Must end with a plausible file extension (2..12 chars) and have a filename stem before the dot
  const base = path.posix.basename(clean.replace(/\\/g, '/'));
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = base.slice(dot + 1);
  return /^[A-Za-z0-9_-]{2,12}$/.test(ext) && !/^\d+$/.test(ext);
}

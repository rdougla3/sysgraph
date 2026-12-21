import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc } from 'jsonc-parser';
import Parser from 'web-tree-sitter';
import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import { normalizeHttpEndpoint } from '../assembler/http-linker.js';
import {
  toPosixPath,
  type ExposedHttpRoute,
  type ExtractionContext,
  type ExtractionResult,
  type Extractor,
  type FileDiDescriptor,
  type OutboundHttpCall,
  type ProxyRouteRule,
  type RawDiInjection,
  type RawDiProducer,
  type RawDiTypeDecl,
  type ServiceRoutingMetadata,
  type VirtualFile,
} from '../types.js';
import {
  computeCommonJavaBasePackages,
  discoverRepoTopology,
  resolveFileServiceAndGroup,
  resolveOwningServiceId,
  resolvePropertyPlaceholderValue,
  type WorkspacePackageInfo,
} from './build-topology.js';
import { extractPythonDiFromAst, extractTsJsDiFromAst } from './di-ast.js';
import {
  extractPythonHttpFromAst,
  extractTsJsHttpFromAst,
  loadTsEnvironmentConsts,
} from './http-ast.js';
import {
  analyzeJavaAst,
  resolveJavaImportsForFile,
  type RawHttpCall,
  type RawHttpRoute,
} from './java-ast.js';

const CODE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|java)$/;
const TEST_OR_DECL_RE =
  /(?:\.d\.ts$|\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs)$|(?:^|\/)(?:tests?|__tests__|e2e|fixtures)\/|(?:^|\/)src\/test\/|(?:Test|Tests)\.java$)/;

type GrammarName = 'typescript' | 'tsx' | 'javascript' | 'python' | 'java';

interface CachedAstSummary {
  grammarName: GrammarName;
  imports: string[];
  exportedClasses: string[];
  isEntrypoint: boolean;
  entrypointKind?: string;
  javaPackage?: string;
  javaWildcardPackages?: string[];
  javaReferencedSimpleTypes?: string[];
  exposedRoutes: RawHttpRoute[];
  outboundCalls: RawHttpCall[];
  isDiProvider: boolean;
  isDiConsumer: boolean;
  definedStereotypes: string[];
  diTypes: RawDiTypeDecl[];
  diProducers: RawDiProducer[];
  diInjections: RawDiInjection[];
}

interface TsPathAlias {
  prefix: string;
  wildcard: boolean;
  targets: string[]; // repo-relative target prefixes
}

// Process-wide singleton WASM grammar & AST summary cache
let parserInitPromise: Promise<Map<GrammarName, Parser.Language>> | null = null;
const astCache = new Map<string, CachedAstSummary>();

async function loadGrammars(): Promise<Map<GrammarName, Parser.Language>> {
  if (!parserInitPromise) {
    parserInitPromise = (async () => {
      const bundledWasmsDir = resolveWasmsDir();
      const runtimeWasm = bundledWasmsDir ? path.join(bundledWasmsDir, 'tree-sitter.wasm') : null;
      if (runtimeWasm && fs.existsSync(runtimeWasm)) {
        await Parser.init({
          locateFile: () => runtimeWasm,
        });
      } else {
        await Parser.init();
      }

      const grammarDir = bundledWasmsDir ?? resolveNodeModulesWasmsOutDir();
      const map = new Map<GrammarName, Parser.Language>();
      for (const name of ['typescript', 'tsx', 'javascript', 'python', 'java'] as const) {
        const wasmPath = path.join(grammarDir, `tree-sitter-${name}.wasm`);
        const lang = await Parser.Language.load(wasmPath);
        map.set(name, lang);
      }
      return map;
    })();
  }
  return parserInitPromise;
}

function resolveWasmsDir(): string | null {
  if (process.env.SYSGRAPH_WASMS_DIR && fs.existsSync(process.env.SYSGRAPH_WASMS_DIR)) {
    return process.env.SYSGRAPH_WASMS_DIR;
  }
  try {
    const here =
      typeof __dirname === 'string'
        ? __dirname
        : path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.join(here, 'wasms');
    if (
      fs.existsSync(path.join(candidate, 'tree-sitter-typescript.wasm')) &&
      fs.existsSync(path.join(candidate, 'tree-sitter-java.wasm'))
    ) {
      return candidate;
    }
  } catch {
    // Fallback to node_modules resolution
  }
  return null;
}

function resolveNodeModulesWasmsOutDir(): string {
  const baseUrl =
    typeof import.meta?.url === 'string' && import.meta.url
      ? import.meta.url
      : `file://${process.cwd()}/index.js`;
  const req = createRequire(baseUrl);
  const wasmsPkgDir = path.dirname(req.resolve('tree-sitter-wasms/package.json'));
  return path.join(wasmsPkgDir, 'out');
}

function grammarForFile(relPath: string): GrammarName | null {
  if (relPath.endsWith('.tsx') || relPath.endsWith('.jsx')) return 'tsx';
  if (relPath.endsWith('.ts') || relPath.endsWith('.mts') || relPath.endsWith('.cts')) {
    return 'typescript';
  }
  if (relPath.endsWith('.js') || relPath.endsWith('.mjs') || relPath.endsWith('.cjs')) {
    return 'javascript';
  }
  if (relPath.endsWith('.py')) return 'python';
  if (relPath.endsWith('.java')) return 'java';
  return null;
}

export class CodeAstExtractor implements Extractor {
  readonly name = 'code-ast';

  async extract(ctx: ExtractionContext): Promise<ExtractionResult> {
    const grammars = await loadGrammars();
    const nodes = new Map<string, GraphNode>();
    const edges = new Map<string, GraphEdge>();
    const exportedClasses = new Map<string, string>();
    const fileNodeByRelPath = new Map<string, string>();
    const exposedHttpRoutes: ExposedHttpRoute[] = [];
    const outboundHttpCalls: OutboundHttpCall[] = [];
    const serviceRoutingMetadata: ServiceRoutingMetadata[] = [];
    const proxyRouteRules: ProxyRouteRule[] = [];
    const fileDiDescriptors: FileDiDescriptor[] = [];

    for (const root of ctx.roots) {
      const repoFiles = ctx.filesByRepo.get(root.id) ?? [];
      const fileLookup = new Map<string, VirtualFile>();
      for (const f of repoFiles) {
        fileLookup.set(f.relPath, f);
      }

      const codeFiles = repoFiles.filter(
        (f) => CODE_EXT_RE.test(f.relPath) && !TEST_OR_DECL_RE.test(f.relPath),
      );
      if (codeFiles.length === 0) continue;

      // 1. Discover general build/workspace topology (Maven, Gradle, npm/Angular, Python, or plain directories)
      const topology = await discoverRepoTopology({
        repoId: root.id,
        repoName: root.name,
        repoFiles,
        fileLookup,
        nodes,
        edges,
      });
      serviceRoutingMetadata.push(...topology.serviceRoutingMetadata);
      proxyRouteRules.push(...topology.proxyRouteRules);

      // 2. Discover tsconfig path aliases & Angular/TS environment*.ts constants
      const tsAliases = await loadTsPathAliases(repoFiles);
      const tsEnvConsts = await loadTsEnvironmentConsts(repoFiles);
      const envDigest =
        tsEnvConsts.size > 0
          ? crypto
              .createHash('sha1')
              .update(JSON.stringify(Array.from(tsEnvConsts.entries())))
              .digest('hex')
              .slice(0, 12)
          : '';

      // 3. Parse ASTs first (with content-hash cache) so Java package hierarchies & module sizes are known before grouping
      const rawParsed: Array<{
        file: VirtualFile;
        grammarName: GrammarName;
        ast: CachedAstSummary;
      }> = [];
      const fileCountByModuleDir = new Map<string, number>();

      for (const file of codeFiles) {
        const grammarName = grammarForFile(file.relPath);
        if (!grammarName) continue;

        let text: string;
        try {
          text = await file.readText();
        } catch {
          continue;
        }

        const sha = crypto.createHash('sha256').update(text).digest('hex');
        const cacheKey =
          grammarName === 'typescript' || grammarName === 'tsx' || grammarName === 'javascript'
            ? `${grammarName}:${envDigest}:${sha}`
            : `${grammarName}:${sha}`;
        let ast = astCache.get(cacheKey);
        if (!ast) {
          const lang = grammars.get(grammarName)!;
          ast = parseFileWithTreeSitter(lang, grammarName, text, file.relPath, tsEnvConsts);
          if (astCache.size > 30_000) {
            astCache.clear();
          }
          astCache.set(cacheKey, ast);
        }

        for (const mod of topology.moduleByDir.values()) {
          if (mod.dirRelPath && file.relPath.startsWith(`${mod.dirRelPath}/`)) {
            fileCountByModuleDir.set(
              mod.dirRelPath,
              (fileCountByModuleDir.get(mod.dirRelPath) ?? 0) + 1,
            );
          }
        }

        rawParsed.push({ file, grammarName, ast });
      }

      // Compute common base Java package per container so sub-packages label cleanly (`controller`, `service`, etc.)
      const javaContainerEntries: Array<{ containerId: string; javaPackage?: string }> = [];
      for (const item of rawParsed) {
        if (item.grammarName !== 'java' || !item.ast.javaPackage) continue;
        let containerId = resolveOwningServiceId(
          item.file.relPath,
          topology.appServicesByDir,
          topology.defaultServiceId,
        );
        for (const mod of topology.moduleByDir.values()) {
          if (mod.dirRelPath && item.file.relPath.startsWith(`${mod.dirRelPath}/`)) {
            containerId = mod.groupNodeId;
          }
        }
        javaContainerEntries.push({ containerId, javaPackage: item.ast.javaPackage });
      }
      const commonJavaBasePkgByContainer = computeCommonJavaBasePackages(javaContainerEntries);

      // 4. Create Tier 3 File nodes, assign to Tier 2 modules/groups, and index Java FQCNs + HTTP endpoints
      const parsedPerFile = new Map<
        string,
        {
          file: VirtualFile;
          fileNodeId: string;
          parentServiceId: string;
          parentGroupId: string;
          ast: CachedAstSummary;
        }
      >();
      const javaFileByFqcn = new Map<string, string>();

      for (const { file, grammarName, ast } of rawParsed) {
        const { parentServiceId, parentGroupId } = resolveFileServiceAndGroup({
          repoId: root.id,
          file,
          javaPackage: ast.javaPackage,
          commonJavaBasePkgByContainer,
          fileCountByModuleDir,
          topology,
          nodes,
          edges,
        });

        const fileNodeId = `file:${root.id}:${file.relPath}`;
        fileNodeByRelPath.set(`${root.id}:${file.relPath}`, fileNodeId);

        const subkind =
          grammarName === 'python'
            ? 'python-file'
            : grammarName === 'java'
              ? 'java-file'
              : 'ts-js-file';
        const langTag =
          grammarName === 'python'
            ? 'python'
            : grammarName === 'java'
              ? 'java'
              : 'typescript';

        nodes.set(
          fileNodeId,
          GraphNodeSchema.parse({
            id: fileNodeId,
            kind: 'file',
            subkind,
            tier: 3,
            parentId: parentGroupId,
            repoId: root.id,
            label: path.posix.basename(file.relPath),
            summary: ast.isEntrypoint
              ? `Entrypoint (${ast.entrypointKind ?? 'module'}) — ${file.relPath}`
              : file.relPath,
            sourceLocation: {
              filePath: file.relPath,
              absPath: file.absPath,
              repoId: root.id,
              line: 1,
            },
            tags: [
              langTag,
              ...(ast.isEntrypoint ? ['entrypoint'] : []),
              ...(ast.exposedRoutes.length > 0 ? ['http-endpoint'] : []),
            ],
            metadata: {
              relPath: file.relPath,
              javaPackage: ast.javaPackage,
              importCount: ast.imports.length,
              exportedClasses: ast.exportedClasses,
              exposedRouteCount: ast.exposedRoutes.length || undefined,
            },
          }),
        );

        addEdge(edges, {
          from: parentGroupId,
          to: fileNodeId,
          kind: 'contains',
        });

        for (const cls of ast.exportedClasses) {
          exportedClasses.set(`${root.id}:${cls}`, fileNodeId);
          if (grammarName === 'java') {
            const fqcn = ast.javaPackage ? `${ast.javaPackage}.${cls}` : cls;
            javaFileByFqcn.set(fqcn, file.relPath);
          }
        }

        // Index exposed HTTP routes
        for (const rawRoute of ast.exposedRoutes) {
          const norm = normalizeHttpEndpoint(rawRoute.path);
          if (!norm) continue;
          exposedHttpRoutes.push({
            repoId: root.id,
            fileNodeId,
            serviceNodeId: parentServiceId,
            groupNodeId: parentGroupId,
            method: rawRoute.method,
            normalizedPath: norm.normalizedPath,
            displayPath: norm.displayPath,
          });
        }

        // Index outbound HTTP client calls (resolving any Spring/config property base URLs if present!)
        const svcProps = topology.configPropsByServiceId.get(parentServiceId);
        for (const rawCall of ast.outboundCalls) {
          let urlExpr = rawCall.urlOrPath;
          let hint = rawCall.targetHint;

          // Resolve `${prop.key:default}` inside urlExpr or look up property key hint in application.yml/.properties
          if (urlExpr.includes('${')) {
            urlExpr = resolvePropertyPlaceholderValue(urlExpr, svcProps);
          }
          if (hint && svcProps?.has(hint)) {
            const propUrl = resolvePropertyPlaceholderValue(svcProps.get(hint)!, svcProps);
            if (propUrl && !/^https?:\/\//i.test(urlExpr)) {
              urlExpr = `${propUrl.replace(/\/+$/, '')}/${urlExpr.replace(/^\/+/, '')}`;
            }
          }

          const norm = normalizeHttpEndpoint(urlExpr);
          if (!norm) continue;
          outboundHttpCalls.push({
            repoId: root.id,
            fileNodeId,
            serviceNodeId: parentServiceId,
            groupNodeId: parentGroupId,
            method: rawCall.method,
            normalizedPath: norm.normalizedPath,
            displayPath: norm.displayPath,
            targetHint: norm.hostPortHint ?? hint,
          });
        }

        parsedPerFile.set(file.relPath, {
          file,
          fileNodeId,
          parentServiceId,
          parentGroupId,
          ast,
        });
      }

      // 5. Resolve deterministic file -> file import edges across TS/JS, Python, and Java + emit DI descriptors
      for (const { file, fileNodeId, parentServiceId, parentGroupId, ast } of parsedPerFile.values()) {
        const resolvedImportFileIds: string[] = [];

        if (ast.grammarName === 'java') {
          const javaTargets = resolveJavaImportsForFile({
            importerRelPath: file.relPath,
            ast: {
              javaPackage: ast.javaPackage,
              explicitImports: ast.imports,
              wildcardPackages: ast.javaWildcardPackages ?? [],
              referencedSimpleTypes: ast.javaReferencedSimpleTypes ?? [],
            },
            javaFileByFqcn,
          });
          for (const targetRelPath of javaTargets) {
            const targetInfo = parsedPerFile.get(targetRelPath);
            if (!targetInfo || targetInfo.fileNodeId === fileNodeId) continue;
            resolvedImportFileIds.push(targetInfo.fileNodeId);
            addEdge(edges, {
              from: fileNodeId,
              to: targetInfo.fileNodeId,
              kind: 'imports',
            });
          }
        } else {
          const isPy = ast.grammarName === 'python';
          for (const rawSpec of ast.imports) {
            const targetRelPath = isPy
              ? resolvePythonImport(file.relPath, rawSpec, parsedPerFile)
              : resolveTsJsImport(
                  file.relPath,
                  rawSpec,
                  parsedPerFile,
                  topology.workspacePackages,
                  tsAliases,
                );

            if (!targetRelPath || targetRelPath === file.relPath) continue;
            const targetInfo = parsedPerFile.get(targetRelPath);
            if (!targetInfo) continue;

            resolvedImportFileIds.push(targetInfo.fileNodeId);
            addEdge(edges, {
              from: fileNodeId,
              to: targetInfo.fileNodeId,
              kind: 'imports',
            });
          }
        }

        if (
          ast.isDiProvider ||
          ast.isDiConsumer ||
          ast.definedStereotypes.length > 0 ||
          ast.diTypes.length > 0 ||
          ast.diProducers.length > 0 ||
          ast.diInjections.length > 0
        ) {
          fileDiDescriptors.push({
            repoId: root.id,
            fileNodeId,
            serviceNodeId: parentServiceId,
            groupNodeId: parentGroupId,
            language:
              ast.grammarName === 'java'
                ? 'java'
                : ast.grammarName === 'python'
                  ? 'python'
                  : 'typescript',
            javaPackage: ast.javaPackage,
            explicitImports: ast.imports,
            wildcardPackages: ast.javaWildcardPackages ?? [],
            resolvedImportFileIds,
            definedStereotypes: ast.definedStereotypes,
            isDiProvider: ast.isDiProvider,
            isDiConsumer: ast.isDiConsumer,
            types: ast.diTypes,
            producers: ast.diProducers,
            injections: ast.diInjections,
          });
        }
      }
    }

    return {
      nodes: Array.from(nodes.values()),
      edges: Array.from(edges.values()),
      exportedClasses,
      fileNodeByRelPath,
      exposedHttpRoutes,
      outboundHttpCalls,
      serviceRoutingMetadata,
      proxyRouteRules,
      fileDiDescriptors,
    };
  }
}

async function loadTsPathAliases(repoFiles: VirtualFile[]): Promise<TsPathAlias[]> {
  const aliases: TsPathAlias[] = [];
  const tsconfigs = repoFiles.filter((f) =>
    /(?:^|\/)tsconfig(?:\.[a-zA-Z0-9_-]+)?\.json$/.test(f.relPath),
  );

  for (const tf of tsconfigs) {
    try {
      const cfg = parseJsonc(await tf.readText(), [], { allowTrailingComma: true }) as {
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      };
      const pathsObj = cfg?.compilerOptions?.paths;
      if (!pathsObj || typeof pathsObj !== 'object') continue;
      const tfDir = path.posix.dirname(tf.relPath);
      const baseUrl = cfg.compilerOptions?.baseUrl ?? '.';
      const baseDir = toPosixPath(path.posix.join(tfDir === '.' ? '' : tfDir, baseUrl));

      for (const [pattern, rawTargets] of Object.entries(pathsObj)) {
        if (!Array.isArray(rawTargets) || rawTargets.length === 0) continue;
        const wildcard = pattern.endsWith('/*');
        const prefix = wildcard ? pattern.slice(0, -1) : pattern;
        const targets = rawTargets.map((t) => {
          const clean = wildcard && t.endsWith('/*') ? t.slice(0, -1) : t;
          return toPosixPath(path.posix.join(baseDir === '.' ? '' : baseDir, clean));
        });
        aliases.push({ prefix, wildcard, targets });
      }
    } catch {
      // Ignore invalid tsconfig
    }
  }
  return aliases;
}

function parseFileWithTreeSitter(
  language: Parser.Language,
  grammarName: GrammarName,
  source: string,
  relPath: string,
  tsEnvConsts: ReadonlyMap<string, string>,
): CachedAstSummary {
  const parser = new Parser();
  parser.setLanguage(language);
  const tree = parser.parse(source);

  if (grammarName === 'java') {
    const javaRes = analyzeJavaAst(tree.rootNode);
    tree.delete();
    parser.delete();
    return {
      grammarName,
      imports: javaRes.explicitImports,
      exportedClasses: javaRes.exportedClasses,
      isEntrypoint: javaRes.isEntrypoint,
      entrypointKind: javaRes.entrypointKind,
      javaPackage: javaRes.javaPackage,
      javaWildcardPackages: javaRes.wildcardPackages,
      javaReferencedSimpleTypes: javaRes.referencedSimpleTypes,
      exposedRoutes: javaRes.exposedRoutes,
      outboundCalls: javaRes.outboundCalls,
      isDiProvider: javaRes.isDiProvider,
      isDiConsumer: javaRes.isDiConsumer,
      definedStereotypes: javaRes.definedStereotypes,
      diTypes: javaRes.diTypes,
      diProducers: javaRes.diProducers,
      diInjections: javaRes.diInjections,
    };
  }

  const imports = new Set<string>();
  const exportedClasses = new Set<string>();
  let isEntrypoint = /(?:^|\/)(?:index|main|server|worker|app|cli|graph)\.(?:ts|tsx|js|mjs|py)$/.test(
    relPath,
  );
  let entrypointKind: string | undefined = isEntrypoint ? 'module-entry' : undefined;
  let exposedRoutes: RawHttpRoute[] = [];
  let outboundCalls: RawHttpCall[] = [];
  let diSummary = {
    isDiProvider: false,
    isDiConsumer: false,
    diTypes: [] as RawDiTypeDecl[],
    diProducers: [] as RawDiProducer[],
    diInjections: [] as RawDiInjection[],
  };

  if (grammarName === 'python') {
    visitPythonAst(tree.rootNode, imports, (kind) => {
      isEntrypoint = true;
      entrypointKind = kind;
    });
    const pyHttp = extractPythonHttpFromAst(tree.rootNode);
    exposedRoutes = pyHttp.exposedRoutes;
    outboundCalls = pyHttp.outboundCalls;
    diSummary = extractPythonDiFromAst(tree.rootNode);
  } else {
    visitTsJsAst(tree.rootNode, imports, exportedClasses, (kind) => {
      isEntrypoint = true;
      entrypointKind = kind;
    });
    const tsHttp = extractTsJsHttpFromAst(tree.rootNode, tsEnvConsts);
    exposedRoutes = tsHttp.exposedRoutes;
    outboundCalls = tsHttp.outboundCalls;
    diSummary = extractTsJsDiFromAst(tree.rootNode);
  }

  tree.delete();
  parser.delete();

  return {
    grammarName,
    imports: Array.from(imports),
    exportedClasses: Array.from(exportedClasses),
    isEntrypoint,
    entrypointKind,
    exposedRoutes,
    outboundCalls,
    isDiProvider: diSummary.isDiProvider,
    isDiConsumer: diSummary.isDiConsumer,
    definedStereotypes: [],
    diTypes: diSummary.diTypes,
    diProducers: diSummary.diProducers,
    diInjections: diSummary.diInjections,
  };
}

function visitTsJsAst(
  root: Parser.SyntaxNode,
  imports: Set<string>,
  exportedClasses: Set<string>,
  markEntrypoint: (kind: string) => void,
): void {
  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const type = node.type;

    if (type === 'import_statement' || type === 'export_statement') {
      const srcNode = node.childForFieldName('source');
      if (srcNode) {
        const spec = stripQuotes(srcNode.text);
        if (spec) imports.add(spec);
      }
      if (type === 'export_statement') {
        const decl = node.childForFieldName('declaration');
        if (decl && (decl.type === 'class_declaration' || decl.type === 'abstract_class_declaration')) {
          const nameNode = decl.childForFieldName('name');
          if (nameNode?.text) exportedClasses.add(nameNode.text);
        }
        if (/\bfetch\s*\(/.test(node.text) && node.text.startsWith('export default')) {
          markEntrypoint('worker-fetch');
        }
      }
    } else if (type === 'class_declaration') {
      const nameNode = node.childForFieldName('name');
      if (nameNode?.text) exportedClasses.add(nameNode.text);
    } else if (type === 'call_expression') {
      const fnNode = node.childForFieldName('function');
      const argsNode = node.childForFieldName('arguments');
      const fnText = fnNode?.text ?? '';
      if ((fnText === 'require' || fnText === 'import' || fnNode?.type === 'import') && argsNode) {
        const firstStr = argsNode.namedChildren.find(
          (c) => c.type === 'string' || c.type === 'template_string',
        );
        if (firstStr) {
          const spec = stripQuotes(firstStr.text);
          if (spec && !spec.includes('${')) imports.add(spec);
        }
      }
      if (fnText === 'serve' || fnText.endsWith('.listen') || fnText === 'bootstrapApplication') {
        markEntrypoint(fnText === 'bootstrapApplication' ? 'angular-bootstrap' : 'http-server');
      }
    }

    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }
}

function visitPythonAst(
  root: Parser.SyntaxNode,
  imports: Set<string>,
  markEntrypoint: (kind: string) => void,
): void {
  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const type = node.type;

    if (type === 'import_statement') {
      for (const child of node.namedChildren) {
        if (child.type === 'dotted_name') {
          imports.add(child.text);
        } else if (child.type === 'aliased_import') {
          const nameNode = child.childForFieldName('name');
          if (nameNode?.text) imports.add(nameNode.text);
        }
      }
    } else if (type === 'import_from_statement') {
      const modNode = node.childForFieldName('module_name');
      if (modNode?.text) {
        imports.add(modNode.text);
        for (const child of node.namedChildren) {
          if (child !== modNode && child.type === 'dotted_name') {
            imports.add(`${modNode.text}.${child.text}`);
          }
        }
      }
    } else if (type === 'if_statement') {
      const cond = node.childForFieldName('condition');
      if (cond?.text.includes('__name__') && cond.text.includes('__main__')) {
        markEntrypoint('python-main');
      }
    } else if (type === 'call') {
      const fn = node.childForFieldName('function');
      if (fn?.text === 'FastAPI' || fn?.text === 'StateGraph') {
        markEntrypoint(fn.text);
      }
    }

    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }
}

function resolveTsJsImport(
  importerRelPath: string,
  specifier: string,
  knownFiles: Map<string, unknown>,
  workspacePackages: Map<string, WorkspacePackageInfo>,
  tsAliases: TsPathAlias[],
): string | null {
  for (const [pkgName, pkgInfo] of workspacePackages.entries()) {
    if (specifier === pkgName) {
      if (pkgInfo.entryFileRelPath && knownFiles.has(pkgInfo.entryFileRelPath)) {
        return pkgInfo.entryFileRelPath;
      }
    } else if (specifier.startsWith(`${pkgName}/`)) {
      const subpath = specifier.slice(pkgName.length + 1);
      const hit =
        probeTsCandidate(`${pkgInfo.dirRelPath}/src/${subpath}`, knownFiles) ??
        probeTsCandidate(`${pkgInfo.dirRelPath}/${subpath}`, knownFiles);
      if (hit) return hit;
    }
  }

  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const dir = path.posix.dirname(importerRelPath);
    const joined = toPosixPath(path.posix.join(dir === '.' ? '' : dir, specifier));
    return probeTsCandidate(joined, knownFiles);
  }

  for (const alias of tsAliases) {
    if (alias.wildcard && specifier.startsWith(alias.prefix)) {
      const rest = specifier.slice(alias.prefix.length);
      for (const targetPrefix of alias.targets) {
        const candidate = toPosixPath(`${targetPrefix}${rest}`);
        const hit = probeTsCandidate(candidate, knownFiles);
        if (hit) return hit;
      }
    } else if (!alias.wildcard && specifier === alias.prefix) {
      for (const target of alias.targets) {
        const hit = probeTsCandidate(target, knownFiles);
        if (hit) return hit;
      }
    }
  }

  return null;
}

function probeTsCandidate(baseNoOrWithExt: string, knownFiles: Map<string, unknown>): string | null {
  if (knownFiles.has(baseNoOrWithExt)) return baseNoOrWithExt;

  const stripped = baseNoOrWithExt.replace(/\.(mjs|cjs|js|jsx)$/, '');
  const extensions = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'];
  for (const ext of extensions) {
    if (knownFiles.has(`${stripped}${ext}`)) return `${stripped}${ext}`;
    if (stripped !== baseNoOrWithExt && knownFiles.has(`${baseNoOrWithExt}${ext}`)) {
      return `${baseNoOrWithExt}${ext}`;
    }
  }
  for (const ext of extensions) {
    if (knownFiles.has(`${stripped}/index${ext}`)) return `${stripped}/index${ext}`;
  }
  return null;
}

function resolvePythonImport(
  importerRelPath: string,
  specifier: string,
  knownFiles: Map<string, unknown>,
): string | null {
  let baseDir = '';
  let modulePart = specifier;

  if (specifier.startsWith('.')) {
    const dotMatch = specifier.match(/^(\.+)(.*)$/);
    if (!dotMatch) return null;
    const dotCount = dotMatch[1]!.length;
    modulePart = dotMatch[2] ?? '';
    let curDir = path.posix.dirname(importerRelPath);
    for (let i = 1; i < dotCount; i++) {
      curDir = path.posix.dirname(curDir);
    }
    baseDir = curDir === '.' ? '' : curDir;
  }

  const relModulePath = modulePart ? modulePart.replace(/\./g, '/') : '';
  const targetPrefix = toPosixPath(
    baseDir && relModulePath
      ? `${baseDir}/${relModulePath}`
      : baseDir || relModulePath,
  );
  if (!targetPrefix) return null;

  const candidates = [
    `${targetPrefix}.py`,
    `${targetPrefix}/__init__.py`,
    `src/${targetPrefix}.py`,
    `src/${targetPrefix}/__init__.py`,
  ];
  for (const c of candidates) {
    if (knownFiles.has(c)) return c;
  }
  return null;
}

function stripQuotes(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' || first === "'" || first === '`') && first === last) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function addEdge(
  edges: Map<string, GraphEdge>,
  input: { from: string; to: string; kind: GraphEdge['kind']; label?: string },
): void {
  const id = `edge:${input.from}->${input.to}:${input.kind}`;
  if (!edges.has(id)) {
    edges.set(id, GraphEdgeSchema.parse({ id, ...input }));
  }
}

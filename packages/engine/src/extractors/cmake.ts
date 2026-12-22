import path from 'node:path';
import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import { toPosixPath, type VirtualFile } from '../types.js';
import type { BuildModuleDescriptor } from './build-topology.js';

export interface CMakeTargetTopologyInfo {
  name: string;
  kind: 'executable' | 'library' | 'interface';
  dirRelPath: string;
  cmakeFileRelPath: string;
  /** GraphNode id: Tier 1 service id for executable, Tier 2 group id for library/interface */
  nodeId: string;
  /** Tier 2 group id owning this target's files */
  groupNodeId: string;
  /** Tier 1 service id owning this target */
  parentServiceId: string;
  explicitSourceRelPaths: string[];
  effectiveIncludeDirs: string[];
  customResourceRelPaths: string[];
  linkedExternalLibs: string[];
}

export interface DiscoveredCMakeTopology {
  projectName?: string;
  targetsByName: Map<string, CMakeTargetTopologyInfo>;
  targetBySourceRelPath: Map<string, CMakeTargetTopologyInfo>;
  hasExecutables: boolean;
  hasLibraries: boolean;
}

interface RawCMakeCommand {
  name: string;
  rawBody: string;
}

interface ParsedCMakeTarget {
  name: string;
  kind: 'executable' | 'library' | 'interface';
  dirRelPath: string;
  cmakeFileRelPath: string;
  sources: string[];
  publicIncludeDirs: string[];
  privateIncludeDirs: string[];
  publicLinks: string[];
  privateLinks: string[];
  customDeps: string[];
}

const TEST_DIR_RE = /(?:^|\/)(?:tests?|testing|__tests__|fixtures)(?:\/|$)/i;
const CMAKE_SOURCE_SENTINEL = '__CMAKE_SOURCE_DIR__';
const CMAKE_BINARY_SENTINEL = '__CMAKE_BINARY_DIR__';

const LIB_TYPE_KEYWORDS = new Set([
  'STATIC',
  'SHARED',
  'MODULE',
  'OBJECT',
  'INTERFACE',
  'EXCLUDE_FROM_ALL',
]);

const EXEC_MODIFIER_KEYWORDS = new Set([
  'WIN32',
  'MACOSX_BUNDLE',
  'EXCLUDE_FROM_ALL',
]);

const VISIBILITY_KEYWORDS = new Set(['PUBLIC', 'PRIVATE', 'INTERFACE']);

/**
 * Parses `CMakeLists.txt` hierarchy across a repository, extracting native executables,
 * static/shared/interface libraries, generator-expression conditional sources, transitive
 * `PUBLIC`/`INTERFACE` include search paths, `target_link_libraries` edges, and
 * `add_custom_command` / `add_custom_target` static resource inputs.
 */
export async function discoverCMakeTopology(params: {
  repoId: string;
  repoName: string;
  repoFiles: VirtualFile[];
  fileLookup: Map<string, VirtualFile>;
  defaultServiceId: string;
  appServicesByDir: Map<string, string>;
  moduleByDir: Map<string, BuildModuleDescriptor>;
  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
}): Promise<DiscoveredCMakeTopology | null> {
  const {
    repoId,
    repoName,
    repoFiles,
    fileLookup,
    defaultServiceId,
    appServicesByDir,
    moduleByDir,
    nodes,
    edges,
  } = params;

  const cmakeFiles = repoFiles
    .filter((f) => /(?:^|\/)CMakeLists\.txt$/.test(f.relPath))
    .sort((a, b) => a.relPath.length - b.relPath.length);

  if (cmakeFiles.length === 0) return null;

  let projectName: string | undefined;
  const parsedTargets = new Map<string, ParsedCMakeTarget>();
  const customOutputToDeps = new Map<string, string[]>();
  const customTargetToDeps = new Map<string, string[]>();
  const varsByDir = new Map<string, Map<string, string[]>>();

  for (const cf of cmakeFiles) {
    let text: string;
    try {
      text = await cf.readText();
    } catch {
      continue;
    }

    const dirRelPath = normalizeDirRelPath(path.posix.dirname(cf.relPath));
    const vars = inheritParentVars(dirRelPath, varsByDir);
    vars.set('CMAKE_SOURCE_DIR', [CMAKE_SOURCE_SENTINEL]);
    vars.set('PROJECT_SOURCE_DIR', [CMAKE_SOURCE_SENTINEL]);
    vars.set('CMAKE_CURRENT_SOURCE_DIR', [
      dirRelPath ? `${CMAKE_SOURCE_SENTINEL}/${dirRelPath}` : CMAKE_SOURCE_SENTINEL,
    ]);
    vars.set('CMAKE_BINARY_DIR', [CMAKE_BINARY_SENTINEL]);
    vars.set('PROJECT_BINARY_DIR', [CMAKE_BINARY_SENTINEL]);
    vars.set('CMAKE_CURRENT_BINARY_DIR', [
      dirRelPath ? `${CMAKE_BINARY_SENTINEL}/${dirRelPath}` : CMAKE_BINARY_SENTINEL,
    ]);
    varsByDir.set(dirRelPath, vars);

    const commands = parseCMakeCommands(stripCMakeComments(text));
    evaluateCMakeCommandBlock({
      commands,
      dirRelPath,
      cmakeFileRelPath: cf.relPath,
      vars,
      parsedTargets,
      customOutputToDeps,
      customTargetToDeps,
      onProjectName: (name) => {
        if (!projectName) projectName = name;
      },
    });
  }

  // Filter out unit-test targets living in `tests/` directories
  const archTargets = new Map<string, ParsedCMakeTarget>();
  for (const [name, tgt] of parsedTargets.entries()) {
    if (TEST_DIR_RE.test(tgt.dirRelPath)) continue;
    if (
      tgt.sources.length > 0 &&
      tgt.sources.every((s) => TEST_DIR_RE.test(s) || /(?:^|\/)test_[^/]+\.[a-z]+$/i.test(s))
    ) {
      continue;
    }
    archTargets.set(name, tgt);
  }

  if (archTargets.size === 0) return null;

  const executables = Array.from(archTargets.values()).filter((t) => t.kind === 'executable');
  const libraries = Array.from(archTargets.values()).filter((t) => t.kind !== 'executable');

  // Ensure root library workspace / application service node exists when libraries exist or no root service exists
  if (libraries.length > 0 || executables.length === 0) {
    const rootCmake = fileLookup.get('CMakeLists.txt') ?? cmakeFiles[0];
    const hasSubExecutables = executables.length > 0;
    const svcLabel = hasSubExecutables
      ? `${projectName || repoName} (Core & Libraries)`
      : projectName || repoName;
    nodes.set(
      defaultServiceId,
      GraphNodeSchema.parse({
        id: defaultServiceId,
        kind: 'service',
        subkind: hasSubExecutables ? 'monorepo-packages' : 'native-application',
        tier: 1,
        repoId,
        label: svcLabel,
        summary: hasSubExecutables
          ? `CMake C/C++ libraries and interfaces in ${projectName || repoName}`
          : `CMake C/C++ project (${projectName || repoName})`,
        sourceLocation: rootCmake
          ? { filePath: rootCmake.relPath, absPath: rootCmake.absPath, repoId }
          : undefined,
        tags: ['cmake', 'cpp'],
      }),
    );
  }

  const countTargetsInDir = new Map<string, number>();
  for (const tgt of archTargets.values()) {
    countTargetsInDir.set(tgt.dirRelPath, (countTargetsInDir.get(tgt.dirRelPath) ?? 0) + 1);
  }

  // Resolve custom-command -> custom-target -> workspace resource files
  const resolveWorkspaceResourceDeps = (depTokens: string[]): string[] => {
    const found = new Set<string>();
    const visited = new Set<string>();
    const queue = [...depTokens];

    while (queue.length > 0) {
      const item = queue.shift()!;
      if (!item || visited.has(item)) continue;
      visited.add(item);

      if (fileLookup.has(item)) {
        found.add(item);
      }
      const fromCustomTarget = customTargetToDeps.get(item);
      if (fromCustomTarget) {
        queue.push(...fromCustomTarget);
      }
      const fromCustomOut = customOutputToDeps.get(item);
      if (fromCustomOut) {
        queue.push(...fromCustomOut);
      }
    }
    return Array.from(found);
  };

  // Compute transitive effective include directories for each CMake target
  const computeEffectiveIncludes = (startTarget: ParsedCMakeTarget): string[] => {
    const dirs = new Set<string>();
    if (startTarget.dirRelPath) dirs.add(startTarget.dirRelPath);
    for (const d of startTarget.privateIncludeDirs) dirs.add(d);
    for (const d of startTarget.publicIncludeDirs) dirs.add(d);

    const visitedTargets = new Set<string>([startTarget.name]);
    const queue = [...startTarget.publicLinks, ...startTarget.privateLinks];

    while (queue.length > 0) {
      const depName = queue.shift()!;
      if (visitedTargets.has(depName)) continue;
      visitedTargets.add(depName);

      const depTgt = archTargets.get(depName);
      if (!depTgt) continue;
      for (const inc of depTgt.publicIncludeDirs) {
        dirs.add(inc);
      }
      for (const transitivePub of depTgt.publicLinks) {
        if (!visitedTargets.has(transitivePub)) {
          queue.push(transitivePub);
        }
      }
    }

    return Array.from(dirs);
  };

  const targetsByName = new Map<string, CMakeTargetTopologyInfo>();
  const targetBySourceRelPath = new Map<string, CMakeTargetTopologyInfo>();

  // 1. Register Executable Targets (Tier 1 Services + enclosing Tier 2 module group)
  for (const exe of executables) {
    const slug = exe.dirRelPath
      ? `${exe.dirRelPath.replace(/\//g, ':')}:${exe.name}`
      : exe.name;
    const svcId =
      exe.dirRelPath === '' && libraries.length === 0 && executables.length === 1
        ? defaultServiceId
        : `service:app:${repoId}:${slug}`;
    const cmakeVf = fileLookup.get(exe.cmakeFileRelPath);

    const externalLibs = [...exe.publicLinks, ...exe.privateLinks].filter(
      (l) => !archTargets.has(l) && !isCMakeKeywordOrFlag(l),
    );

    if (exe.dirRelPath && (countTargetsInDir.get(exe.dirRelPath) ?? 0) === 1) {
      appServicesByDir.set(exe.dirRelPath, svcId);
    }

    nodes.set(
      svcId,
      GraphNodeSchema.parse({
        id: svcId,
        kind: 'service',
        subkind: 'native-executable',
        tier: 1,
        repoId,
        label: exe.name,
        summary: exe.dirRelPath
          ? `CMake executable target (${exe.dirRelPath})`
          : `CMake executable target (${exe.name})`,
        sourceLocation: cmakeVf
          ? { filePath: cmakeVf.relPath, absPath: cmakeVf.absPath, repoId }
          : { filePath: exe.cmakeFileRelPath, repoId },
        tags: ['cmake', 'cpp', 'executable'],
        metadata: {
          dirRelPath: exe.dirRelPath,
          cmakeTarget: exe.name,
          externalLibraries: externalLibs.length > 0 ? externalLibs : undefined,
        },
      }),
    );

    const modLabel = exe.dirRelPath ? path.posix.basename(exe.dirRelPath) : exe.name;
    const groupNodeId = `group:cmake:${svcId}:${exe.name}`;
    nodes.set(
      groupNodeId,
      GraphNodeSchema.parse({
        id: groupNodeId,
        kind: 'group',
        subkind: 'cmake-executable',
        tier: 2,
        parentId: svcId,
        repoId,
        label: modLabel,
        summary: `Executable module (${exe.name})`,
        sourceLocation: cmakeVf
          ? { filePath: cmakeVf.relPath, absPath: cmakeVf.absPath, repoId }
          : { filePath: exe.cmakeFileRelPath, repoId },
        tags: ['cmake-target', 'executable'],
        metadata: {
          dirRelPath: exe.dirRelPath,
          cmakeTarget: exe.name,
        },
      }),
    );
    addCMakeEdge(edges, { from: svcId, to: groupNodeId, kind: 'contains' });

    if (exe.dirRelPath && (countTargetsInDir.get(exe.dirRelPath) ?? 0) === 1) {
      moduleByDir.set(exe.dirRelPath, {
        dirRelPath: exe.dirRelPath,
        groupNodeId,
        parentServiceId: svcId,
        label: modLabel,
        subkind: 'cmake-executable',
      });
    }

    const customRes = resolveWorkspaceResourceDeps([
      ...exe.customDeps,
      ...exe.sources.filter((s) => !isCodeSourcePath(s)),
    ]);

    const info: CMakeTargetTopologyInfo = {
      name: exe.name,
      kind: 'executable',
      dirRelPath: exe.dirRelPath,
      cmakeFileRelPath: exe.cmakeFileRelPath,
      nodeId: svcId,
      groupNodeId,
      parentServiceId: svcId,
      explicitSourceRelPaths: exe.sources.filter((s) => fileLookup.has(s)),
      effectiveIncludeDirs: computeEffectiveIncludes(exe),
      customResourceRelPaths: customRes,
      linkedExternalLibs: externalLibs,
    };
    targetsByName.set(exe.name, info);
    for (const src of info.explicitSourceRelPaths) {
      targetBySourceRelPath.set(src, info);
    }
  }

  // 2. Register Library & Interface Targets (Tier 2 Groups under defaultServiceId)
  for (const lib of libraries) {
    const groupNodeId = `group:cmake:${repoId}:${lib.name}`;
    const subkind = lib.kind === 'interface' ? 'cmake-interface' : 'cmake-library';
    const cmakeVf = fileLookup.get(lib.cmakeFileRelPath);
    const externalLibs = [...lib.publicLinks, ...lib.privateLinks].filter(
      (l) => !archTargets.has(l) && !isCMakeKeywordOrFlag(l),
    );

    // For root-declared INTERFACE libraries (e.g. `ar_fpv_interfaces` pointing at `include/`),
    // infer its effective module directory from its primary non-root include folder!
    let effectiveModDir = lib.dirRelPath;
    if (!effectiveModDir && lib.kind === 'interface') {
      const subInc = lib.publicIncludeDirs.find(
        (d) => d !== '' && !d.startsWith('..') && !moduleByDir.has(d),
      );
      if (subInc) {
        effectiveModDir = subInc;
      }
    }

    nodes.set(
      groupNodeId,
      GraphNodeSchema.parse({
        id: groupNodeId,
        kind: 'group',
        subkind,
        tier: 2,
        parentId: defaultServiceId,
        repoId,
        label: lib.name,
        summary:
          lib.kind === 'interface'
            ? `CMake interface header target (${effectiveModDir || lib.cmakeFileRelPath})`
            : `CMake library target (${effectiveModDir || lib.cmakeFileRelPath})`,
        sourceLocation: cmakeVf
          ? { filePath: cmakeVf.relPath, absPath: cmakeVf.absPath, repoId }
          : { filePath: lib.cmakeFileRelPath, repoId },
        tags: ['cmake-target', subkind],
        metadata: {
          dirRelPath: effectiveModDir,
          cmakeTarget: lib.name,
          externalLibraries: externalLibs.length > 0 ? externalLibs : undefined,
        },
      }),
    );
    addCMakeEdge(edges, { from: defaultServiceId, to: groupNodeId, kind: 'contains' });

    if (
      effectiveModDir &&
      (!moduleByDir.has(effectiveModDir) || (countTargetsInDir.get(effectiveModDir) ?? 0) <= 1)
    ) {
      moduleByDir.set(effectiveModDir, {
        dirRelPath: effectiveModDir,
        groupNodeId,
        parentServiceId: defaultServiceId,
        label: lib.name,
        subkind,
      });
    }

    const customRes = resolveWorkspaceResourceDeps([
      ...lib.customDeps,
      ...lib.sources.filter((s) => !isCodeSourcePath(s)),
    ]);

    const info: CMakeTargetTopologyInfo = {
      name: lib.name,
      kind: lib.kind,
      dirRelPath: effectiveModDir,
      cmakeFileRelPath: lib.cmakeFileRelPath,
      nodeId: groupNodeId,
      groupNodeId,
      parentServiceId: defaultServiceId,
      explicitSourceRelPaths: lib.sources.filter((s) => fileLookup.has(s)),
      effectiveIncludeDirs: computeEffectiveIncludes(lib),
      customResourceRelPaths: customRes,
      linkedExternalLibs: externalLibs,
    };
    targetsByName.set(lib.name, info);
    for (const src of info.explicitSourceRelPaths) {
      targetBySourceRelPath.set(src, info);
    }
  }

  // 3. Emit deterministic `target_link_libraries` edges between internal CMake targets
  for (const rawTgt of archTargets.values()) {
    const fromInfo = targetsByName.get(rawTgt.name);
    if (!fromInfo) continue;
    const allDeps = new Set([...rawTgt.publicLinks, ...rawTgt.privateLinks]);
    for (const depName of allDeps) {
      const toInfo = targetsByName.get(depName);
      if (!toInfo || toInfo.nodeId === fromInfo.nodeId) continue;
      const fromNode = nodes.get(fromInfo.nodeId);
      const toNode = nodes.get(toInfo.nodeId);
      if (fromNode?.parentId === toInfo.nodeId || toNode?.parentId === fromInfo.nodeId) continue;
      addCMakeEdge(edges, {
        from: fromInfo.nodeId,
        to: toInfo.nodeId,
        kind: 'imports',
        label: 'cmake link',
      });
    }
  }

  return {
    projectName,
    targetsByName,
    targetBySourceRelPath,
    hasExecutables: executables.length > 0,
    hasLibraries: libraries.length > 0,
  };
}

// ============================================================================
// Internal CMake Lexer & Mini-Evaluator
// ============================================================================

function evaluateCMakeCommandBlock(params: {
  commands: RawCMakeCommand[];
  dirRelPath: string;
  cmakeFileRelPath: string;
  vars: Map<string, string[]>;
  parsedTargets: Map<string, ParsedCMakeTarget>;
  customOutputToDeps: Map<string, string[]>;
  customTargetToDeps: Map<string, string[]>;
  onProjectName: (name: string) => void;
}): void {
  const {
    commands,
    dirRelPath,
    cmakeFileRelPath,
    vars,
    parsedTargets,
    customOutputToDeps,
    customTargetToDeps,
    onProjectName,
  } = params;

  let idx = 0;
  while (idx < commands.length) {
    const cmd = commands[idx]!;
    const lower = cmd.name.toLowerCase();

    // Unroll `foreach(LOOP_VAR items...) ... endforeach()` blocks so shader/source lists expand accurately
    if (lower === 'foreach') {
      let depth = 1;
      const bodyCmds: RawCMakeCommand[] = [];
      idx++;
      while (idx < commands.length && depth > 0) {
        const inner = commands[idx]!;
        const innerLower = inner.name.toLowerCase();
        if (innerLower === 'foreach') depth++;
        else if (innerLower === 'endforeach') {
          depth--;
          if (depth === 0) {
            idx++;
            break;
          }
        }
        bodyCmds.push(inner);
        idx++;
      }

      const loopArgs = expandAndTokenizeArgs(cmd.rawBody, vars);
      const loopVar = loopArgs[0];
      let iterItems = loopArgs.slice(1);
      if (iterItems[0] === 'IN' && iterItems[1] === 'LISTS') {
        iterItems = iterItems.slice(2).flatMap((listName) => vars.get(listName) ?? []);
      } else if (iterItems[0] === 'IN' && iterItems[1] === 'ITEMS') {
        iterItems = iterItems.slice(2);
      }

      if (loopVar && iterItems.length > 0 && iterItems.length <= 256) {
        const prevVal = vars.get(loopVar);
        for (const item of iterItems) {
          vars.set(loopVar, [item]);
          evaluateCMakeCommandBlock({
            ...params,
            commands: bodyCmds,
          });
        }
        if (prevVal !== undefined) vars.set(loopVar, prevVal);
        else vars.delete(loopVar);
      }
      continue;
    }

    const args = expandAndTokenizeArgs(cmd.rawBody, vars);
    idx++;
    if (args.length === 0) continue;

    switch (lower) {
      case 'project': {
        const pName = args[0]?.trim();
        if (pName && !pName.startsWith('$')) {
          onProjectName(pName);
          vars.set('PROJECT_NAME', [pName]);
        }
        break;
      }

      case 'set': {
        const varName = args[0];
        if (!varName) break;
        const cacheIdx = args.indexOf('CACHE');
        const parentScopeIdx = args.indexOf('PARENT_SCOPE');
        const endIdx =
          cacheIdx >= 1
            ? cacheIdx
            : parentScopeIdx >= 1
              ? parentScopeIdx
              : args.length;
        vars.set(varName, args.slice(1, endIdx));
        break;
      }

      case 'list': {
        const op = args[0]?.toUpperCase();
        const varName = args[1];
        if (op === 'APPEND' && varName) {
          const cur = vars.get(varName) ?? [];
          vars.set(varName, [...cur, ...args.slice(2)]);
        }
        break;
      }

      case 'get_filename_component': {
        const outVar = args[0];
        const inputPath = args[1];
        const mode = args[2]?.toUpperCase();
        if (outVar && inputPath && mode) {
          const norm = toPosixPath(inputPath);
          if (mode === 'NAME') {
            vars.set(outVar, [path.posix.basename(norm)]);
          } else if (mode === 'NAME_WE') {
            const base = path.posix.basename(norm);
            const dot = base.indexOf('.');
            vars.set(outVar, [dot > 0 ? base.slice(0, dot) : base]);
          } else if (mode === 'DIRECTORY' || mode === 'PATH') {
            vars.set(outVar, [normalizeDirRelPath(path.posix.dirname(norm))]);
          }
        }
        break;
      }

      case 'add_library': {
        const targetName = args[0];
        if (!targetName) break;
        const rest = args.slice(1);
        if (rest.includes('IMPORTED') || rest.includes('ALIAS')) break;

        const isInterface = rest.includes('INTERFACE');
        const rawSources = rest.filter((tok) => !LIB_TYPE_KEYWORDS.has(tok));
        const sources = resolveCMakePathList(rawSources, dirRelPath);

        parsedTargets.set(targetName, {
          name: targetName,
          kind: isInterface ? 'interface' : 'library',
          dirRelPath,
          cmakeFileRelPath,
          sources,
          publicIncludeDirs: [],
          privateIncludeDirs: [],
          publicLinks: [],
          privateLinks: [],
          customDeps: [],
        });
        break;
      }

      case 'add_executable': {
        const targetName = args[0];
        if (!targetName) break;
        const rest = args.slice(1);
        if (rest.includes('IMPORTED') || rest.includes('ALIAS')) break;

        const rawSources = rest.filter((tok) => !EXEC_MODIFIER_KEYWORDS.has(tok));
        const sources = resolveCMakePathList(rawSources, dirRelPath);

        parsedTargets.set(targetName, {
          name: targetName,
          kind: 'executable',
          dirRelPath,
          cmakeFileRelPath,
          sources,
          publicIncludeDirs: [],
          privateIncludeDirs: [],
          publicLinks: [],
          privateLinks: [],
          customDeps: [],
        });
        break;
      }

      case 'target_sources': {
        const target = parsedTargets.get(args[0] ?? '');
        if (!target) break;
        const rawSources = args
          .slice(1)
          .filter((t) => !VISIBILITY_KEYWORDS.has(t) && t !== 'FILE_SET' && t !== 'HEADERS');
        for (const s of resolveCMakePathList(rawSources, dirRelPath)) {
          if (!target.sources.includes(s)) target.sources.push(s);
        }
        break;
      }

      case 'target_include_directories': {
        const target = parsedTargets.get(args[0] ?? '');
        if (!target) break;
        let currentVis: 'PUBLIC' | 'PRIVATE' | 'INTERFACE' =
          target.kind === 'interface' ? 'INTERFACE' : 'PRIVATE';

        for (const rawTok of args.slice(1)) {
          if (rawTok === 'SYSTEM' || rawTok === 'BEFORE' || rawTok === 'AFTER') continue;
          if (rawTok === 'PUBLIC' || rawTok === 'PRIVATE' || rawTok === 'INTERFACE') {
            currentVis = rawTok;
            continue;
          }
          for (const unwrapped of unwrapCMakeGenEx(rawTok)) {
            if (!unwrapped || unwrapped.startsWith(CMAKE_BINARY_SENTINEL)) continue;
            const normDir = resolveCMakeRelPath(unwrapped, dirRelPath, true);
            if (normDir === null) continue;
            if (currentVis === 'PRIVATE') {
              if (!target.privateIncludeDirs.includes(normDir)) {
                target.privateIncludeDirs.push(normDir);
              }
            } else if (!target.publicIncludeDirs.includes(normDir)) {
              target.publicIncludeDirs.push(normDir);
            }
          }
        }
        break;
      }

      case 'target_link_libraries': {
        const target = parsedTargets.get(args[0] ?? '');
        if (!target) break;
        let currentVis: 'PUBLIC' | 'PRIVATE' | 'INTERFACE' =
          target.kind === 'interface' ? 'INTERFACE' : 'PUBLIC';

        for (const rawTok of args.slice(1)) {
          if (rawTok === 'PUBLIC' || rawTok === 'PRIVATE' || rawTok === 'INTERFACE') {
            currentVis = rawTok;
            continue;
          }
          if (rawTok === 'LINK_PUBLIC' || rawTok === 'LINK_INTERFACE_LIBRARIES') {
            currentVis = 'PUBLIC';
            continue;
          }
          if (rawTok === 'LINK_PRIVATE') {
            currentVis = 'PRIVATE';
            continue;
          }
          for (const dep of unwrapCMakeGenEx(rawTok)) {
            if (!dep || isCMakeKeywordOrFlag(dep)) continue;
            if (currentVis === 'PRIVATE') {
              if (!target.privateLinks.includes(dep)) target.privateLinks.push(dep);
            } else if (!target.publicLinks.includes(dep)) {
              target.publicLinks.push(dep);
            }
          }
        }
        break;
      }

      case 'add_custom_command': {
        const outputs: string[] = [];
        const depends: string[] = [];
        let section: 'NONE' | 'OUTPUT' | 'DEPENDS' = 'NONE';
        const stopKeywords = new Set([
          'OUTPUT',
          'COMMAND',
          'MAIN_DEPENDENCY',
          'DEPENDS',
          'BYPRODUCTS',
          'IMPLICIT_DEPENDS',
          'WORKING_DIRECTORY',
          'COMMENT',
          'DEPFILE',
          'JOB_POOL',
          'VERBATIM',
          'APPEND',
          'USES_TERMINAL',
          'COMMAND_EXPAND_LISTS',
          'TARGET',
          'PRE_BUILD',
          'PRE_LINK',
          'POST_BUILD',
        ]);

        for (const tok of args) {
          if (tok === 'OUTPUT') {
            section = 'OUTPUT';
            continue;
          }
          if (tok === 'DEPENDS' || tok === 'MAIN_DEPENDENCY') {
            section = 'DEPENDS';
            continue;
          }
          if (stopKeywords.has(tok)) {
            section = 'NONE';
            continue;
          }
          if (section === 'OUTPUT') {
            outputs.push(normalizeCMakeTokenPath(tok, dirRelPath));
          } else if (section === 'DEPENDS') {
            depends.push(normalizeCMakeTokenPath(tok, dirRelPath));
          }
        }

        for (const outKey of outputs) {
          const prev = customOutputToDeps.get(outKey) ?? [];
          customOutputToDeps.set(outKey, [...prev, ...depends]);
        }
        break;
      }

      case 'add_custom_target': {
        const custName = args[0];
        if (!custName) break;
        const depends: string[] = [];
        let inDeps = false;
        const stopKeywords = new Set([
          'COMMAND',
          'WORKING_DIRECTORY',
          'COMMENT',
          'BYPRODUCTS',
          'VERBATIM',
          'USES_TERMINAL',
          'COMMAND_EXPAND_LISTS',
          'JOB_POOL',
          'SOURCES',
        ]);
        for (const tok of args.slice(1)) {
          if (tok === 'DEPENDS' || tok === 'SOURCES') {
            inDeps = true;
            continue;
          }
          if (stopKeywords.has(tok)) {
            inDeps = false;
            continue;
          }
          if (inDeps) {
            depends.push(normalizeCMakeTokenPath(tok, dirRelPath));
          }
        }
        customTargetToDeps.set(custName, depends);
        break;
      }

      case 'add_dependencies': {
        const target = parsedTargets.get(args[0] ?? '');
        if (!target) break;
        for (const dep of args.slice(1)) {
          if (!target.customDeps.includes(dep)) {
            target.customDeps.push(dep);
          }
        }
        break;
      }
    }
  }
}

function inheritParentVars(
  dirRelPath: string,
  varsByDir: ReadonlyMap<string, Map<string, string[]>>,
): Map<string, string[]> {
  let bestParent: Map<string, string[]> | undefined;
  let bestLen = -1;
  for (const [candDir, candVars] of varsByDir.entries()) {
    if (candDir === dirRelPath) continue;
    if (candDir === '' || dirRelPath.startsWith(`${candDir}/`)) {
      if (candDir.length > bestLen) {
        bestParent = candVars;
        bestLen = candDir.length;
      }
    }
  }
  const cloned = new Map<string, string[]>();
  if (bestParent) {
    for (const [k, v] of bestParent.entries()) {
      cloned.set(k, [...v]);
    }
  }
  return cloned;
}

export function stripCMakeComments(source: string): string {
  let out = '';
  let i = 0;
  let inQuotes = false;

  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '\\' && inQuotes && i + 1 < source.length) {
      out += ch + source[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += ch;
      i++;
      continue;
    }
    if (!inQuotes && ch === '#') {
      // Bracket comment `#[[ ... ]]`
      if (source.startsWith('#[[', i)) {
        const closeIdx = source.indexOf(']]', i + 3);
        i = closeIdx >= 0 ? closeIdx + 2 : source.length;
        continue;
      }
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function parseCMakeCommands(cleaned: string): RawCMakeCommand[] {
  const cmds: RawCMakeCommand[] = [];
  let i = 0;
  const n = cleaned.length;

  while (i < n) {
    while (i < n && /\s/.test(cleaned[i]!)) i++;
    if (i >= n) break;

    const nameStart = i;
    while (i < n && /[A-Za-z0-9_]/.test(cleaned[i]!)) i++;
    const name = cleaned.slice(nameStart, i);

    while (i < n && /[ \t\r\n]/.test(cleaned[i]!)) i++;
    if (!name || cleaned[i] !== '(') {
      while (i < n && cleaned[i] !== '\n') i++;
      continue;
    }

    i++; // consume '('
    const bodyStart = i;
    let parenDepth = 1;
    let inQuotes = false;

    while (i < n && parenDepth > 0) {
      const ch = cleaned[i]!;
      if (ch === '\\' && inQuotes && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (!inQuotes) {
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth--;
      }
      i++;
    }

    const rawBody = cleaned.slice(bodyStart, Math.max(bodyStart, i - 1));
    cmds.push({ name, rawBody });
  }

  return cmds;
}

function expandAndTokenizeArgs(
  rawBody: string,
  vars: ReadonlyMap<string, string[]>,
): string[] {
  const rawTokens: Array<{ text: string; quoted: boolean }> = [];
  let i = 0;
  const n = rawBody.length;

  while (i < n) {
    while (i < n && /\s/.test(rawBody[i]!)) i++;
    if (i >= n) break;

    if (rawBody[i] === '"') {
      i++;
      let buf = '';
      while (i < n && rawBody[i] !== '"') {
        if (rawBody[i] === '\\' && i + 1 < n) {
          buf += rawBody[i + 1]!;
          i += 2;
        } else {
          buf += rawBody[i]!;
          i++;
        }
      }
      if (rawBody[i] === '"') i++;
      rawTokens.push({ text: buf, quoted: true });
      continue;
    }

    let buf = '';
    let genExDepth = 0;
    while (i < n) {
      const ch = rawBody[i]!;
      if (genExDepth === 0 && /\s/.test(ch)) break;
      if (ch === '$' && rawBody[i + 1] === '<') {
        genExDepth++;
        buf += '$<';
        i += 2;
        continue;
      }
      if (ch === '>' && genExDepth > 0) {
        genExDepth--;
        buf += '>';
        i++;
        continue;
      }
      buf += ch;
      i++;
    }
    if (buf) rawTokens.push({ text: buf, quoted: false });
  }

  const out: string[] = [];
  for (const tok of rawTokens) {
    // Pure `${VAR}` unquoted reference expands directly into multi-element CMake list!
    const pureVar = !tok.quoted ? /^\$\{([A-Za-z0-9_]+)\}$/.exec(tok.text) : null;
    if (pureVar?.[1]) {
      const list = vars.get(pureVar[1]);
      if (list) {
        for (const item of list) {
          for (const sub of item.split(';')) {
            if (sub !== '') out.push(sub);
          }
        }
      }
      continue;
    }

    const interpolated = tok.text.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_m, key: string) => {
      const val = vars.get(key);
      return val ? val.join(';') : '';
    });

    if (!tok.quoted && interpolated.includes(';')) {
      for (const part of interpolated.split(';')) {
        if (part) out.push(part);
      }
    } else if (interpolated || tok.quoted) {
      out.push(interpolated);
    }
  }
  return out;
}

/**
 * Unwraps CMake generator expressions (`$<$<BOOL:...>:file.cpp>`, `$<BUILD_INTERFACE:dir>`).
 * Drops `$<INSTALL_INTERFACE:...>` so install-prefix paths don't pollute workspace lookups.
 */
export function unwrapCMakeGenEx(token: string): string[] {
  const trimmed = token.trim();
  if (!trimmed) return [];
  if (!trimmed.startsWith('$<') || !trimmed.endsWith('>')) {
    return [trimmed];
  }

  const inner = trimmed.slice(2, -1);
  let depth = 0;
  let colonIdx = -1;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '$' && inner[i + 1] === '<') {
      depth++;
      i++;
    } else if (inner[i] === '>' && depth > 0) {
      depth--;
    } else if (inner[i] === ':' && depth === 0) {
      colonIdx = i;
      break;
    }
  }

  if (colonIdx < 0) return [];
  const head = inner.slice(0, colonIdx).trim();
  const payload = inner.slice(colonIdx + 1).trim();

  if (head === 'INSTALL_INTERFACE') return [];
  if (!payload) return [];

  // Payload may be semicolon-separated or another nested generator expression
  const parts = splitTopLevelSemicolons(payload);
  return parts.flatMap((p) => unwrapCMakeGenEx(p));
}

function splitTopLevelSemicolons(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '$' && s[i + 1] === '<') {
      depth++;
      i++;
    } else if (s[i] === '>' && depth > 0) {
      depth--;
    } else if (s[i] === ';' && depth === 0) {
      const piece = s.slice(start, i).trim();
      if (piece) out.push(piece);
      start = i + 1;
    }
  }
  const tail = s.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function resolveCMakePathList(rawTokens: string[], dirRelPath: string): string[] {
  const out: string[] = [];
  for (const raw of rawTokens) {
    for (const unwrapped of unwrapCMakeGenEx(raw)) {
      if (!unwrapped || unwrapped.startsWith(CMAKE_BINARY_SENTINEL)) continue;
      const resolved = resolveCMakeRelPath(unwrapped, dirRelPath, false);
      if (resolved && !out.includes(resolved)) {
        out.push(resolved);
      }
    }
  }
  return out;
}

function resolveCMakeRelPath(
  rawPath: string,
  dirRelPath: string,
  allowEmptyRoot: boolean,
): string | null {
  let clean = toPosixPath(rawPath.trim()).replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean || clean === '.') {
    return allowEmptyRoot ? dirRelPath : null;
  }
  if (clean.includes('$<') || clean.includes('${')) return null;

  let joined: string;
  if (clean === CMAKE_SOURCE_SENTINEL) {
    joined = '';
  } else if (clean.startsWith(`${CMAKE_SOURCE_SENTINEL}/`)) {
    joined = path.posix.normalize(clean.slice(CMAKE_SOURCE_SENTINEL.length + 1));
  } else {
    joined = dirRelPath
      ? path.posix.normalize(path.posix.join(dirRelPath, clean))
      : path.posix.normalize(clean);
  }

  const norm = joined === '.' ? '' : joined.replace(/\/+$/, '');
  if (norm.startsWith('..')) return null;
  if (!allowEmptyRoot && !norm) return null;
  return norm;
}

function normalizeCMakeTokenPath(tok: string, dirRelPath: string): string {
  const clean = toPosixPath(tok.trim()).replace(/^\/+/, '');
  if (!clean) return '';
  if (clean.startsWith(CMAKE_BINARY_SENTINEL)) {
    return path.posix.normalize(clean);
  }
  if (clean === CMAKE_SOURCE_SENTINEL) {
    return '';
  }
  if (clean.startsWith(`${CMAKE_SOURCE_SENTINEL}/`)) {
    return path.posix.normalize(clean.slice(CMAKE_SOURCE_SENTINEL.length + 1));
  }
  // Could be a custom target identifier (e.g. `ar_fpv_shaders`) or relative file path (`shaders/foo.vert`)
  if (!clean.includes('/') && !clean.includes('.')) {
    return clean;
  }
  return dirRelPath
    ? path.posix.normalize(path.posix.join(dirRelPath, clean))
    : path.posix.normalize(clean);
}

function normalizeDirRelPath(raw: string): string {
  const p = toPosixPath(raw).replace(/\/+$/, '');
  return p === '.' ? '' : p;
}

function isCMakeKeywordOrFlag(tok: string): boolean {
  if (tok.startsWith('-')) return true;
  return (
    tok === 'OPTIMIZED' ||
    tok === 'DEBUG' ||
    tok === 'GENERAL' ||
    tok === 'optimized' ||
    tok === 'debug' ||
    tok === 'general'
  );
}

function isCodeSourcePath(relPath: string): boolean {
  return /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|ipp|inl|cu|cuh|m|mm)$/i.test(relPath);
}

function addCMakeEdge(
  edges: Map<string, GraphEdge>,
  input: { from: string; to: string; kind: GraphEdge['kind']; label?: string },
): void {
  const id = `edge:${input.from}->${input.to}:${input.kind}${input.label ? `:${input.label}` : ''}`;
  if (!edges.has(id)) {
    edges.set(id, GraphEdgeSchema.parse({ id, ...input }));
  }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc } from 'jsonc-parser';
import Parser from 'web-tree-sitter';
import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import {
  toPosixPath,
  type ExtractionContext,
  type ExtractionResult,
  type Extractor,
  type VirtualFile,
} from '../types.js';

const CODE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/;
const TEST_OR_DECL_RE = /(?:\.d\.ts$|\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs)$|(?:^|\/)(?:tests?|__tests__|e2e|fixtures)\/)/;

type GrammarName = 'typescript' | 'tsx' | 'javascript' | 'python';

interface CachedAstSummary {
  imports: string[];
  exportedClasses: string[];
  isEntrypoint: boolean;
  entrypointKind?: string;
}

interface WorkspacePackageInfo {
  pkgName: string;
  dirRelPath: string;
  groupNodeId: string;
  parentServiceId: string;
  entryFileRelPath?: string;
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
      for (const name of ['typescript', 'tsx', 'javascript', 'python'] as const) {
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
    if (fs.existsSync(path.join(candidate, 'tree-sitter-typescript.wasm'))) {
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

      // 1. Discover monorepo apps/*, services/*, packages/* vs single-service repo
      const {
        defaultServiceId,
        appServicesByDir,
        workspacePackages,
        packageByDir,
      } = await discoverRepoTopology(root.id, root.name, repoFiles, fileLookup, nodes, edges);

      // 2. Discover tsconfig path aliases
      const tsAliases = await loadTsPathAliases(repoFiles);

      // 3. Parse each code file (with content-hash cache), assign to Tier 2 module group, create Tier 3 file node
      const parsedPerFile = new Map<string, { file: VirtualFile; fileNodeId: string; ast: CachedAstSummary }>();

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
        const cacheKey = `${grammarName}:${sha}`;
        let ast = astCache.get(cacheKey);
        if (!ast) {
          const lang = grammars.get(grammarName)!;
          ast = parseFileWithTreeSitter(lang, grammarName, text, file.relPath);
          if (astCache.size > 25_000) {
            astCache.clear();
          }
          astCache.set(cacheKey, ast);
        }

        const { parentGroupId } = ensureGroupHierarchyForFile(
          root.id,
          file,
          defaultServiceId,
          appServicesByDir,
          packageByDir,
          nodes,
          edges,
        );

        const fileNodeId = `file:${root.id}:${file.relPath}`;
        fileNodeByRelPath.set(`${root.id}:${file.relPath}`, fileNodeId);

        const isPy = grammarName === 'python';
        nodes.set(
          fileNodeId,
          GraphNodeSchema.parse({
            id: fileNodeId,
            kind: 'file',
            subkind: isPy ? 'python-file' : 'ts-js-file',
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
              isPy ? 'python' : 'typescript',
              ...(ast.isEntrypoint ? ['entrypoint'] : []),
            ],
            metadata: {
              relPath: file.relPath,
              importCount: ast.imports.length,
              exportedClasses: ast.exportedClasses,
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
        }

        parsedPerFile.set(file.relPath, { file, fileNodeId, ast });
      }

      // 4. Resolve deterministic file -> file import edges
      for (const { file, fileNodeId, ast } of parsedPerFile.values()) {
        const isPy = file.relPath.endsWith('.py');
        for (const rawSpec of ast.imports) {
          const targetRelPath = isPy
            ? resolvePythonImport(file.relPath, rawSpec, parsedPerFile)
            : resolveTsJsImport(file.relPath, rawSpec, parsedPerFile, workspacePackages, tsAliases);

          if (!targetRelPath || targetRelPath === file.relPath) continue;
          const targetInfo = parsedPerFile.get(targetRelPath);
          if (!targetInfo) continue;

          addEdge(edges, {
            from: fileNodeId,
            to: targetInfo.fileNodeId,
            kind: 'imports',
          });
        }
      }
    }

    return {
      nodes: Array.from(nodes.values()),
      edges: Array.from(edges.values()),
      exportedClasses,
      fileNodeByRelPath,
    };
  }
}

async function discoverRepoTopology(
  repoId: string,
  repoName: string,
  repoFiles: VirtualFile[],
  fileLookup: Map<string, VirtualFile>,
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): Promise<{
  defaultServiceId: string;
  appServicesByDir: Map<string, string>;
  workspacePackages: Map<string, WorkspacePackageInfo>;
  packageByDir: Map<string, WorkspacePackageInfo>;
}> {
  const appServicesByDir = new Map<string, string>();
  const workspacePackages = new Map<string, WorkspacePackageInfo>();
  const packageByDir = new Map<string, WorkspacePackageInfo>();

  const subPackageJsons = repoFiles.filter((f) =>
    /^(?:apps|packages|services|tooling)\/[^/]+\/package\.json$/.test(f.relPath),
  );

  // Check for Python or non-npm service subdirectories under services/*
  const serviceDirNames = new Set<string>();
  for (const f of repoFiles) {
    const m = f.relPath.match(/^services\/([^/]+)\//);
    if (m?.[1]) serviceDirNames.add(`services/${m[1]}`);
  }

  const defaultServiceId = `service:repo:${repoId}`;
  const isMonorepo = subPackageJsons.length > 0 || serviceDirNames.size > 0;

  // Create default repo/shared workspace container service node
  const rootManifest =
    fileLookup.get('package.json') ?? fileLookup.get('pyproject.toml') ?? repoFiles[0];
  nodes.set(
    defaultServiceId,
    GraphNodeSchema.parse({
      id: defaultServiceId,
      kind: 'service',
      subkind: isMonorepo ? 'monorepo-packages' : 'application',
      tier: 1,
      repoId,
      label: isMonorepo ? `${repoName} (Shared Packages)` : repoName,
      summary: isMonorepo
        ? `Shared libraries and tooling in ${repoName}`
        : `Application repository (${repoName})`,
      sourceLocation: rootManifest
        ? { filePath: rootManifest.relPath, absPath: rootManifest.absPath, repoId }
        : undefined,
      tags: [isMonorepo ? 'monorepo' : 'app'],
    }),
  );

  for (const pkgFile of subPackageJsons) {
    const dirRelPath = path.posix.dirname(pkgFile.relPath);
    let pkgJson: { name?: string; description?: string; main?: string; exports?: unknown } = {};
    try {
      pkgJson = JSON.parse(await pkgFile.readText()) as typeof pkgJson;
    } catch {
      // Ignore parse error
    }

    const folderName = path.posix.basename(dirRelPath);
    const pkgName = pkgJson.name || folderName;
    const isAppOrService = dirRelPath.startsWith('apps/') || dirRelPath.startsWith('services/');

    if (isAppOrService) {
      const svcId = `service:app:${repoId}:${folderName}`;
      appServicesByDir.set(dirRelPath, svcId);
      nodes.set(
        svcId,
        GraphNodeSchema.parse({
          id: svcId,
          kind: 'service',
          subkind: dirRelPath.startsWith('apps/') ? 'monorepo-app' : 'monorepo-service',
          tier: 1,
          repoId,
          label: `${folderName} (${pkgName})`,
          summary: pkgJson.description || `Monorepo application at ${dirRelPath}`,
          sourceLocation: { filePath: pkgFile.relPath, absPath: pkgFile.absPath, repoId },
          tags: ['app', folderName],
          metadata: { dirRelPath, packageName: pkgName },
        }),
      );
    } else {
      const groupNodeId = `group:pkg:${repoId}:${folderName}`;
      const entryFileRelPath = findPackageEntryFile(dirRelPath, fileLookup);
      const info: WorkspacePackageInfo = {
        pkgName,
        dirRelPath,
        groupNodeId,
        parentServiceId: defaultServiceId,
        entryFileRelPath,
      };
      workspacePackages.set(pkgName, info);
      packageByDir.set(dirRelPath, info);

      nodes.set(
        groupNodeId,
        GraphNodeSchema.parse({
          id: groupNodeId,
          kind: 'group',
          subkind: 'workspace-package',
          tier: 2,
          parentId: defaultServiceId,
          repoId,
          label: pkgName,
          summary: pkgJson.description || `Workspace package (${dirRelPath})`,
          sourceLocation: { filePath: pkgFile.relPath, absPath: pkgFile.absPath, repoId },
          tags: ['package', folderName],
          metadata: { dirRelPath, packageName: pkgName },
        }),
      );
      addEdge(edges, { from: defaultServiceId, to: groupNodeId, kind: 'contains' });
    }
  }

  for (const svcDir of serviceDirNames) {
    if (appServicesByDir.has(svcDir)) continue;
    const folderName = path.posix.basename(svcDir);
    const svcId = `service:app:${repoId}:${folderName}`;
    appServicesByDir.set(svcDir, svcId);
    nodes.set(
      svcId,
      GraphNodeSchema.parse({
        id: svcId,
        kind: 'service',
        subkind: 'monorepo-service',
        tier: 1,
        repoId,
        label: folderName,
        summary: `Service directory (${svcDir})`,
        sourceLocation: { filePath: svcDir, repoId },
        tags: ['service', folderName],
        metadata: { dirRelPath: svcDir },
      }),
    );
  }

  return {
    defaultServiceId,
    appServicesByDir,
    workspacePackages,
    packageByDir,
  };
}

function findPackageEntryFile(
  dirRelPath: string,
  fileLookup: Map<string, VirtualFile>,
): string | undefined {
  const candidates = [
    `${dirRelPath}/src/index.ts`,
    `${dirRelPath}/src/index.tsx`,
    `${dirRelPath}/index.ts`,
    `${dirRelPath}/src/main.ts`,
    `${dirRelPath}/src/index.js`,
  ];
  return candidates.find((c) => fileLookup.has(c));
}

function ensureGroupHierarchyForFile(
  repoId: string,
  file: VirtualFile,
  defaultServiceId: string,
  appServicesByDir: Map<string, string>,
  packageByDir: Map<string, WorkspacePackageInfo>,
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): { parentServiceId: string; parentGroupId: string } {
  // Check if file belongs to a workspace package (packages/* or tooling/*)
  for (const [pkgDir, pkgInfo] of packageByDir.entries()) {
    if (file.relPath.startsWith(`${pkgDir}/`)) {
      return {
        parentServiceId: pkgInfo.parentServiceId,
        parentGroupId: pkgInfo.groupNodeId,
      };
    }
  }

  // Check if file belongs to an app or service directory (apps/* or services/*)
  let parentServiceId = defaultServiceId;
  let relInsideService = file.relPath;
  for (const [appDir, svcId] of appServicesByDir.entries()) {
    if (file.relPath.startsWith(`${appDir}/`)) {
      parentServiceId = svcId;
      relInsideService = file.relPath.slice(appDir.length + 1);
      break;
    }
  }

  // Determine logical Tier 2 module group name from directory segments
  const parts = relInsideService.split('/');
  let moduleKey: string;
  if (parts.length <= 1) {
    moduleKey = 'root';
  } else if ((parts[0] === 'src' || parts[0] === 'app') && parts.length >= 3) {
    moduleKey = `${parts[0]}/${parts[1]}`;
  } else if (parts.length >= 3 && (parts[0] === 'agent' || parts[0] === 'server')) {
    moduleKey = `${parts[0]}/${parts[1]}`;
  } else {
    moduleKey = parts[0]!;
  }

  const groupNodeId = `group:mod:${parentServiceId}:${moduleKey}`;
  if (!nodes.has(groupNodeId)) {
    nodes.set(
      groupNodeId,
      GraphNodeSchema.parse({
        id: groupNodeId,
        kind: 'group',
        subkind: 'directory-module',
        tier: 2,
        parentId: parentServiceId,
        repoId,
        label: moduleKey,
        summary: `Module directory (${moduleKey})`,
        sourceLocation: {
          filePath: path.posix.dirname(file.relPath),
          repoId,
        },
        tags: ['module'],
      }),
    );
    addEdge(edges, { from: parentServiceId, to: groupNodeId, kind: 'contains' });
  }

  return { parentServiceId, parentGroupId: groupNodeId };
}

async function loadTsPathAliases(repoFiles: VirtualFile[]): Promise<TsPathAlias[]> {
  const aliases: TsPathAlias[] = [];
  const tsconfigs = repoFiles.filter((f) => /(?:^|\/)tsconfig(?:\.[a-zA-Z0-9_-]+)?\.json$/.test(f.relPath));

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
): CachedAstSummary {
  const parser = new Parser();
  parser.setLanguage(language);
  const tree = parser.parse(source);

  const imports = new Set<string>();
  const exportedClasses = new Set<string>();
  let isEntrypoint = /(?:^|\/)(?:index|main|server|worker|app|cli|graph)\.(?:ts|tsx|js|mjs|py)$/.test(
    relPath,
  );
  let entrypointKind: string | undefined = isEntrypoint ? 'module-entry' : undefined;

  if (grammarName === 'python') {
    visitPythonAst(tree.rootNode, imports, (kind) => {
      isEntrypoint = true;
      entrypointKind = kind;
    });
  } else {
    visitTsJsAst(tree.rootNode, imports, exportedClasses, (kind) => {
      isEntrypoint = true;
      entrypointKind = kind;
    });
  }

  tree.delete();
  parser.delete();

  return {
    imports: Array.from(imports),
    exportedClasses: Array.from(exportedClasses),
    isEntrypoint,
    entrypointKind,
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
      if (fnText === 'serve' || fnText.endsWith('.listen')) {
        markEntrypoint('http-server');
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
        // Also try module.<symbol> in case the imported name is a submodule file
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
  // 1. Workspace package resolution (e.g. "@reactive-resume/db" or "@reactive-resume/db/schema")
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

  // 2. Relative imports ("./foo", "../bar.js")
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const dir = path.posix.dirname(importerRelPath);
    const joined = toPosixPath(path.posix.join(dir === '.' ? '' : dir, specifier));
    return probeTsCandidate(joined, knownFiles);
  }

  // 3. tsconfig paths aliases (e.g. "@/components/Button")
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

  // Handle TypeScript ESM imports written with .js / .mjs / .jsx extensions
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

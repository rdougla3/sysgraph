import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import picomatch from 'picomatch';
import type {
  DiffCounts,
  DiffMode,
  DiffStatus,
  GraphEdge,
  GraphNode,
  SysGraphConfig,
  SystemGraph,
  WorkspaceRoot,
} from '@sysgraph/schema';
import { assembleGraphFromFiles } from '../assembler/graph-assembler.js';
import { toPosixPath, type VirtualFile } from '../types.js';
import { isBinaryResourcePath } from '../workspace/scanner.js';

const execFileAsync = promisify(execFile);

const ALWAYS_IGNORED_GIT_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'dist-cloudflare',
  'build',
  'cmake-build-debug',
  'cmake-build-release',
  'cmake-build-relwithdebinfo',
  'cmake-build-minsizerel',
  'coverage',
  '.wrangler',
  '.astro',
  '.next',
  '__pycache__',
  'playwright-report',
  'test-results',
  'target',
  '.angular',
  '.gradle',
  '.mvn',
]);

// Process-wide LRU-style cache for git blob texts keyed by immutable 40-char git blob SHA
const gitBlobCache = new Map<string, string>();

export class GitDiffer {
  async applyDiff(
    currentGraph: SystemGraph,
    roots: WorkspaceRoot[],
    config: SysGraphConfig,
    mode: DiffMode,
    explicitBaseRef?: string,
  ): Promise<SystemGraph> {
    if (mode === 'off') {
      return {
        ...currentGraph,
        diffMode: 'off',
        diffBaseRef: undefined,
      };
    }

    const baselineFiles: VirtualFile[] = [];
    const changedRelPathsByRepo = new Map<string, Map<string, 'A' | 'M' | 'D'>>();
    let resolvedRefLabel: string | undefined;
    let anyGitRepo = false;

    const isExtraIgnored =
      config.ignore.length > 0 ? picomatch(config.ignore, { dot: true }) : null;

    for (const root of roots) {
      const isGit = await isGitRepository(root.path);
      if (!isGit) continue;

      const ref = await resolveTargetRef(root.path, mode, explicitBaseRef);
      if (!ref) continue;
      anyGitRepo = true;
      resolvedRefLabel = resolvedRefLabel ?? ref;

      const changedMap = await getChangedPathsAgainstRef(root.path, ref);
      changedRelPathsByRepo.set(root.id, changedMap);

      const treeFiles = await buildVirtualFilesFromGitRef(root, ref, isExtraIgnored);
      baselineFiles.push(...treeFiles);
    }

    if (!anyGitRepo) {
      return {
        ...currentGraph,
        diffMode: mode,
        diffBaseRef: explicitBaseRef ?? (mode === 'working' ? 'HEAD' : 'main'),
      };
    }

    const baselineGraph = await assembleGraphFromFiles({
      roots,
      files: baselineFiles,
      config,
    });

    return mergeDiffIntoGraph(
      currentGraph,
      baselineGraph,
      changedRelPathsByRepo,
      mode,
      resolvedRefLabel,
    );
  }
}

async function isGitRepository(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd,
      maxBuffer: 1024 * 1024,
    });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function resolveTargetRef(
  cwd: string,
  mode: DiffMode,
  explicitBaseRef?: string,
): Promise<string | null> {
  if (explicitBaseRef) {
    if (await refExists(cwd, explicitBaseRef)) return explicitBaseRef;
  }
  if (mode === 'working') {
    return (await refExists(cwd, 'HEAD')) ? 'HEAD' : null;
  }
  for (const candidate of ['main', 'master', 'origin/main', 'origin/master', 'HEAD']) {
    if (await refExists(cwd, candidate)) return candidate;
  }
  return null;
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd,
    });
    return true;
  } catch {
    return false;
  }
}

async function getChangedPathsAgainstRef(
  cwd: string,
  ref: string,
): Promise<Map<string, 'A' | 'M' | 'D'>> {
  const map = new Map<string, 'A' | 'M' | 'D'>();
  try {
    // Compare working tree against <ref> (tracked changes)
    const { stdout: diffOut } = await execFileAsync(
      'git',
      ['diff', '--name-status', '-z', ref],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    const tokens = diffOut.split('\0').filter(Boolean);
    for (let i = 0; i < tokens.length; i += 2) {
      const statusRaw = tokens[i]!;
      let relPath = tokens[i + 1];
      if (statusRaw.startsWith('R') || statusRaw.startsWith('C')) {
        // Rename/Copy has two paths: oldPath, newPath
        const newPath = tokens[i + 2];
        if (relPath) map.set(toPosixPath(relPath), 'D');
        if (newPath) map.set(toPosixPath(newPath), 'A');
        i += 1;
        continue;
      }
      if (!relPath) continue;
      relPath = toPosixPath(relPath);
      if (statusRaw.startsWith('A')) map.set(relPath, 'A');
      else if (statusRaw.startsWith('D')) map.set(relPath, 'D');
      else map.set(relPath, 'M');
    }

    // Untracked files in working tree
    const { stdout: untrackedOut } = await execFileAsync(
      'git',
      ['ls-files', '--others', '--exclude-standard', '-z'],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    for (const rel of untrackedOut.split('\0').filter(Boolean)) {
      map.set(toPosixPath(rel), 'A');
    }
  } catch {
    // Ignore git diff errors
  }
  return map;
}

async function buildVirtualFilesFromGitRef(
  root: WorkspaceRoot,
  ref: string,
  isExtraIgnored: ((s: string) => boolean) | null,
): Promise<VirtualFile[]> {
  const out: VirtualFile[] = [];
  let stdout: string;
  try {
    const res = await execFileAsync('git', ['ls-tree', '-r', '-z', ref], {
      cwd: root.path,
      maxBuffer: 32 * 1024 * 1024,
    });
    stdout = res.stdout;
  } catch {
    return [];
  }

  for (const record of stdout.split('\0').filter(Boolean)) {
    // Format: "<mode> <type> <objectSha>\t<path>"
    const tabIdx = record.indexOf('\t');
    if (tabIdx <= 0) continue;
    const header = record.slice(0, tabIdx).trim().split(/\s+/);
    const type = header[1];
    const blobSha = header[2];
    if (type !== 'blob' || !blobSha) continue;

    const relPath = toPosixPath(record.slice(tabIdx + 1));
    const segments = relPath.split('/');
    if (segments.some((seg) => ALWAYS_IGNORED_GIT_SEGMENTS.has(seg))) continue;
    if (isExtraIgnored?.(relPath)) continue;

    const isBinary = isBinaryResourcePath(relPath);
    out.push({
      repoId: root.id,
      repoName: root.name,
      repoRoot: root.path,
      relPath,
      absPath: path.join(root.path, relPath),
      isBinary,
      contentHash: blobSha,
      readText: async () => {
        if (isBinary) return '';
        const hit = gitBlobCache.get(blobSha);
        if (hit !== undefined) return hit;
        const { stdout: blobText } = await execFileAsync('git', ['cat-file', '-p', blobSha], {
          cwd: root.path,
          maxBuffer: 8 * 1024 * 1024,
        });
        if (gitBlobCache.size > 10_000) {
          gitBlobCache.clear();
        }
        gitBlobCache.set(blobSha, blobText);
        return blobText;
      },
    });
  }

  return out;
}

function mergeDiffIntoGraph(
  currentGraph: SystemGraph,
  baselineGraph: SystemGraph,
  changedRelPathsByRepo: Map<string, Map<string, 'A' | 'M' | 'D'>>,
  mode: DiffMode,
  baseRef?: string,
): SystemGraph {
  const baseNodes = new Map<string, GraphNode>(baselineGraph.nodes.map((n) => [n.id, n]));
  const currNodes = new Map<string, GraphNode>();

  // 1. Classify current nodes as added / modified / unchanged
  for (const node of currentGraph.nodes) {
    const base = baseNodes.get(node.id);
    let diffStatus: DiffStatus = 'unchanged';
    let diffSummary: string | undefined;

    if (!base) {
      diffStatus = 'added';
      diffSummary = `Added since ${baseRef ?? 'baseline'}`;
    } else {
      const repoChanges = node.repoId ? changedRelPathsByRepo.get(node.repoId) : undefined;
      const locPath = node.sourceLocation?.filePath
        ? toPosixPath(node.sourceLocation.filePath)
        : undefined;
      const fileChange = locPath ? repoChanges?.get(locPath) : undefined;

      const structuralChange =
        node.summary !== base.summary ||
        node.subkind !== base.subkind ||
        node.label !== base.label;

      if (node.kind === 'file' && fileChange === 'M') {
        diffStatus = 'modified';
        diffSummary = `File modified vs ${baseRef ?? 'baseline'}`;
      } else if (node.kind !== 'file' && node.kind !== 'group' && (fileChange === 'M' || structuralChange)) {
        diffStatus = 'modified';
        diffSummary = `Configuration or metadata updated vs ${baseRef ?? 'baseline'}`;
      } else if (structuralChange) {
        diffStatus = 'modified';
        diffSummary = `Updated vs ${baseRef ?? 'baseline'}`;
      }
    }

    currNodes.set(node.id, {
      ...node,
      diffStatus,
      diffSummary,
    });
  }

  // 2. Append removed baseline nodes as ghosted nodes
  for (const [id, baseNode] of baseNodes.entries()) {
    if (!currNodes.has(id)) {
      currNodes.set(id, {
        ...baseNode,
        diffStatus: 'removed',
        diffSummary: `Removed since ${baseRef ?? 'baseline'}`,
      });
    }
  }

  // 3. Roll up childDiffCounts up parentId hierarchy & mark unchanged parent containers with changed children as 'modified'
  const childCounts = new Map<string, DiffCounts>();
  for (const node of currNodes.values()) {
    if (node.diffStatus === 'unchanged') continue;
    let parentId = node.parentId;
    const visited = new Set<string>();
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const counts = childCounts.get(parentId) ?? { added: 0, modified: 0, removed: 0 };
      if (node.diffStatus === 'added') counts.added += 1;
      else if (node.diffStatus === 'modified') counts.modified += 1;
      else if (node.diffStatus === 'removed') counts.removed += 1;
      childCounts.set(parentId, counts);
      parentId = currNodes.get(parentId)?.parentId;
    }
  }

  for (const [parentId, counts] of childCounts.entries()) {
    const parent = currNodes.get(parentId);
    if (!parent) continue;
    parent.childDiffCounts = counts;
    if (parent.diffStatus === 'unchanged') {
      parent.diffStatus = 'modified';
      const parts = [
        counts.added > 0 ? `+${counts.added} added` : null,
        counts.modified > 0 ? `~${counts.modified} modified` : null,
        counts.removed > 0 ? `-${counts.removed} removed` : null,
      ].filter(Boolean);
      parent.diffSummary = `Contains child changes (${parts.join(', ')})`;
    }
  }

  // 4. Diff edges
  const baseEdges = new Map<string, GraphEdge>(baselineGraph.edges.map((e) => [e.id, e]));
  const mergedEdges = new Map<string, GraphEdge>();

  for (const edge of currentGraph.edges) {
    const base = baseEdges.get(edge.id);
    let diffStatus: DiffStatus = 'unchanged';
    let diffSummary: string | undefined;

    if (!base) {
      diffStatus = 'added';
      diffSummary = `New dependency edge since ${baseRef ?? 'baseline'}`;
    } else if (edge.weight !== base.weight) {
      diffStatus = 'modified';
      diffSummary = `Dependency count changed (${base.weight} → ${edge.weight})`;
    }

    mergedEdges.set(edge.id, {
      ...edge,
      diffStatus,
      diffSummary,
    });
  }

  for (const [eid, baseEdge] of baseEdges.entries()) {
    if (!mergedEdges.has(eid) && currNodes.has(baseEdge.from) && currNodes.has(baseEdge.to)) {
      mergedEdges.set(eid, {
        ...baseEdge,
        diffStatus: 'removed',
        diffSummary: `Removed dependency edge since ${baseRef ?? 'baseline'}`,
      });
    }
  }

  const finalNodes = Array.from(currNodes.values());
  const finalEdges = Array.from(mergedEdges.values());
  const totalDiffCounts: DiffCounts = { added: 0, modified: 0, removed: 0 };
  const byKind: Record<string, number> = {};

  for (const n of finalNodes) {
    byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
    if (n.diffStatus === 'added') totalDiffCounts.added += 1;
    else if (n.diffStatus === 'modified') totalDiffCounts.modified += 1;
    else if (n.diffStatus === 'removed') totalDiffCounts.removed += 1;
  }

  return {
    ...currentGraph,
    diffMode: mode,
    diffBaseRef: baseRef,
    nodes: finalNodes,
    edges: finalEdges,
    stats: {
      totalNodes: finalNodes.length,
      totalEdges: finalEdges.length,
      scannedFiles: currentGraph.stats.scannedFiles,
      byKind,
      diffCounts: totalDiffCounts,
    },
  };
}

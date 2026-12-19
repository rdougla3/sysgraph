import path from 'node:path';
import picomatch from 'picomatch';
import {
  EMPTY_SYSGRAPH_CONFIG,
  GraphEdgeSchema,
  GraphNodeSchema,
  SystemGraphSchema,
  defaultTierForKind,
  type GraphEdge,
  type GraphNode,
  type SysGraphConfig,
  type SystemGraph,
  type WorkspaceRoot,
} from '@sysgraph/schema';
import { CodeAstExtractor } from '../extractors/code-ast.js';
import { DockerExtractor } from '../extractors/docker.js';
import { GitHubActionsExtractor } from '../extractors/github-actions.js';
import { PostgresAndEnvExtractor } from '../extractors/postgres-env.js';
import { WranglerExtractor } from '../extractors/wrangler.js';
import {
  toPosixPath,
  type ExtractionContext,
  type Extractor,
  type ServiceEntrypointLink,
  type VirtualFile,
  type WranglerClassLink,
} from '../types.js';

const DEFAULT_EXTRACTORS: Extractor[] = [
  new WranglerExtractor(),
  new DockerExtractor(),
  new GitHubActionsExtractor(),
  new PostgresAndEnvExtractor(),
  new CodeAstExtractor(),
];

export interface AssembleOptions {
  roots: WorkspaceRoot[];
  files: VirtualFile[];
  config?: SysGraphConfig;
  extractors?: Extractor[];
}

export async function assembleGraphFromFiles(opts: AssembleOptions): Promise<SystemGraph> {
  const config = opts.config ?? EMPTY_SYSGRAPH_CONFIG;
  const extractors = opts.extractors ?? DEFAULT_EXTRACTORS;

  const filesByRepo = new Map<string, VirtualFile[]>();
  for (const r of opts.roots) filesByRepo.set(r.id, []);
  for (const f of opts.files) {
    const arr = filesByRepo.get(f.repoId);
    if (arr) arr.push(f);
    else filesByRepo.set(f.repoId, [f]);
  }

  const ctx: ExtractionContext = {
    roots: opts.roots,
    files: opts.files,
    filesByRepo,
  };

  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const classLinks: WranglerClassLink[] = [];
  const entrypointLinks: ServiceEntrypointLink[] = [];
  const exportedClasses = new Map<string, string>();
  const fileNodeByRelPath = new Map<string, string>();

  for (const extractor of extractors) {
    const res = await extractor.extract(ctx);
    for (const n of res.nodes) nodes.set(n.id, n);
    for (const e of res.edges) edges.set(e.id, e);
    if (res.classLinks) classLinks.push(...res.classLinks);
    if (res.entrypointLinks) entrypointLinks.push(...res.entrypointLinks);
    if (res.exportedClasses) {
      for (const [k, v] of res.exportedClasses.entries()) exportedClasses.set(k, v);
    }
    if (res.fileNodeByRelPath) {
      for (const [k, v] of res.fileNodeByRelPath.entries()) fileNodeByRelPath.set(k, v);
    }
  }

  // 1. Reconcile inferred Postgres nodes with explicit Docker / Hyperdrive Postgres nodes per repo
  reconcileDatabasesAndServices(opts.roots, nodes, edges);

  // 2. Link GitHub Actions deployment pipelines -> Worker / Docker services in the same repo
  linkPipelinesToServices(nodes, edges);

  // 3. Link Cloudflare Durable Objects / Workflows -> exported TS classes, and service entrypoints -> code modules/files
  linkInfraToCode(classLinks, entrypointLinks, exportedClasses, fileNodeByRelPath, nodes, edges);

  // 4. Prune empty placeholder `service:repo:<id>` if specialized Worker/App services own all groups or link orphan DBs
  pruneEmptyPlaceholderServices(nodes, edges);

  // 5. Apply `.sysgraph.yaml` overrides: semantic groups, node annotations/custom nodes, custom edges
  applySysGraphConfigOverrides(config, nodes, edges);

  // 6. Synchronize `contains` edges with `parentId` & lift cross-module / cross-service edges
  syncHierarchyAndLiftEdges(nodes, edges);

  const nodeList = Array.from(nodes.values());
  const edgeList = Array.from(edges.values());
  const byKind: Record<string, number> = {};
  for (const n of nodeList) {
    byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
  }

  return SystemGraphSchema.parse({
    version: 1,
    generatedAt: new Date().toISOString(),
    systemName:
      config.system?.name ??
      (opts.roots.length === 1 ? opts.roots[0]?.name : `${opts.roots.length}-Repo Workspace`),
    systemDescription: config.system?.description,
    workspaceRoots: opts.roots,
    diffMode: 'off',
    nodes: nodeList,
    edges: edgeList,
    positions: config.positions ?? {},
    stats: {
      totalNodes: nodeList.length,
      totalEdges: edgeList.length,
      byKind,
      diffCounts: { added: 0, modified: 0, removed: 0 },
    },
  });
}

function reconcileDatabasesAndServices(
  roots: WorkspaceRoot[],
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): void {
  for (const root of roots) {
    const inferredPgId = `database:inferred-postgres:${root.id}`;
    const inferredPg = nodes.get(inferredPgId);

    const explicitPgNodes = Array.from(nodes.values()).filter(
      (n) =>
        n.repoId === root.id &&
        n.kind === 'database' &&
        n.id !== inferredPgId &&
        (n.subkind === 'postgres' || n.subkind === 'hyperdrive-postgres'),
    );

    if (inferredPg && explicitPgNodes.length > 0) {
      // Fold migration metadata onto explicit Postgres nodes and drop redundant inferred node
      for (const pg of explicitPgNodes) {
        if (inferredPg.metadata.migrationCount && !pg.metadata.migrationCount) {
          pg.metadata.migrationCount = inferredPg.metadata.migrationCount;
        }
      }
      nodes.delete(inferredPgId);
    }

    // Wire backend application services in this repo (e.g. apps/server or single-app repo) to repo databases if not yet wired
    const repoDbs = Array.from(nodes.values()).filter(
      (n) =>
        n.repoId === root.id &&
        n.kind === 'database' &&
        (n.id.startsWith('database:env:') || n.id.startsWith('database:inferred-postgres:')),
    );
    if (repoDbs.length > 0) {
      const candidateServices = Array.from(nodes.values()).filter(
        (n) =>
          n.repoId === root.id &&
          n.kind === 'service' &&
          (n.id === `service:app:${root.id}:server` ||
            n.id === `service:app:${root.id}:api` ||
            n.id === `service:repo:${root.id}`),
      );
      const primarySvc =
        candidateServices.find((s) => s.id.endsWith(':server') || s.id.endsWith(':api')) ??
        candidateServices[0];
      if (primarySvc) {
        for (const db of repoDbs) {
          upsertEdge(edges, {
            from: primarySvc.id,
            to: db.id,
            kind: 'connects_to',
            label: (db.metadata.envKey as string | undefined) ?? 'SQL',
          });
        }
      }
    }
  }
}

function linkPipelinesToServices(
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): void {
  const allNodes = Array.from(nodes.values());
  const pipelines = allNodes.filter((n) => n.kind === 'pipeline');

  for (const pipe of pipelines) {
    const deploysCf = Boolean(pipe.metadata.deploysCloudflare);
    const deploysDocker = Boolean(pipe.metadata.deploysDocker);
    const isDeploy = Boolean(pipe.metadata.isDeploymentPipeline);

    if (deploysCf) {
      const cfWorkers = allNodes.filter(
        (n) => n.repoId === pipe.repoId && n.subkind === 'cloudflare-worker',
      );
      for (const w of cfWorkers) {
        upsertEdge(edges, { from: pipe.id, to: w.id, kind: 'deploys_to', label: 'CI deploy' });
      }
    }
    if (deploysDocker) {
      const dockerTargets = allNodes.filter(
        (n) =>
          n.repoId === pipe.repoId &&
          (n.subkind === 'docker-compose-stack' || n.subkind === 'docker-image'),
      );
      for (const dt of dockerTargets) {
        upsertEdge(edges, { from: pipe.id, to: dt.id, kind: 'deploys_to', label: 'docker publish' });
      }
    } else if (isDeploy && !deploysCf) {
      const targets = allNodes.filter(
        (n) => n.repoId === pipe.repoId && n.kind === 'deployment_target',
      );
      for (const t of targets) {
        upsertEdge(edges, { from: pipe.id, to: t.id, kind: 'deploys_to', label: 'CD' });
      }
    }
  }
}

function linkInfraToCode(
  classLinks: WranglerClassLink[],
  entrypointLinks: ServiceEntrypointLink[],
  exportedClasses: Map<string, string>,
  fileNodeByRelPath: Map<string, string>,
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): void {
  // Link Durable Objects / Workflows directly to the TS class implementing them
  for (const cl of classLinks) {
    const fileId = exportedClasses.get(`${cl.repoId}:${cl.className}`);
    if (fileId && nodes.has(fileId) && nodes.has(cl.bindingNodeId)) {
      upsertEdge(edges, {
        from: cl.bindingNodeId,
        to: fileId,
        kind: 'calls',
        label: `class ${cl.className}`,
      });
    }
  }

  // Link Worker `main`, Docker bind-mounts/build contexts, and GH Actions deploy scripts to files or app services
  for (const ep of entrypointLinks) {
    if (!nodes.has(ep.serviceNodeId)) continue;
    const cleanRel = toPosixPath(ep.relPath);

    // Exact file match
    const directFileId = fileNodeByRelPath.get(`${ep.repoId}:${cleanRel}`);
    if (directFileId && nodes.has(directFileId)) {
      upsertEdge(edges, {
        from: ep.serviceNodeId,
        to: directFileId,
        kind: 'calls',
        label: 'entrypoint',
      });
      continue;
    }

    // Check if path points inside an app/service directory (e.g. "apps/server/dist-cloudflare/index.js" -> "service:app:<repo>:server")
    const appMatch = cleanRel.match(/^(apps|services)\/([^/]+)(?:\/|$)/);
    if (appMatch?.[2]) {
      const targetAppSvcId = `service:app:${ep.repoId}:${appMatch[2]}`;
      if (nodes.has(targetAppSvcId) && targetAppSvcId !== ep.serviceNodeId) {
        upsertEdge(edges, {
          from: ep.serviceNodeId,
          to: targetAppSvcId,
          kind: 'routes_to',
          label: 'bundle',
        });
      }
    }
  }
}

function pruneEmptyPlaceholderServices(
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): void {
  // In single-Worker repos like cf_ai_research_verifier where Wrangler defines the sole Worker service
  // and `service:repo:<id>` is just a generic wrapper, keep `service:repo:<id>` ONLY if there isn't a single sole Worker,
  // OR re-home child groups under the sole Worker service so drilling into the Worker opens its code modules directly!
  const repoIds = new Set<string>();
  for (const n of nodes.values()) {
    if (n.repoId) repoIds.add(n.repoId);
  }

  for (const repoId of repoIds) {
    const placeholderId = `service:repo:${repoId}`;
    const placeholder = nodes.get(placeholderId);
    if (!placeholder || placeholder.subkind === 'monorepo-packages') continue;

    const cfWorkers = Array.from(nodes.values()).filter(
      (n) => n.repoId === repoId && n.subkind === 'cloudflare-worker',
    );
    const appServices = Array.from(nodes.values()).filter(
      (n) => n.repoId === repoId && n.id.startsWith(`service:app:${repoId}:`),
    );

    if (cfWorkers.length === 1 && appServices.length === 0) {
      const soleWorker = cfWorkers[0]!;
      for (const n of nodes.values()) {
        if (n.parentId === placeholderId) {
          n.parentId = soleWorker.id;
        }
      }
      for (const [eid, e] of Array.from(edges.entries())) {
        if (e.from === placeholderId || e.to === placeholderId) {
          edges.delete(eid);
          const newFrom = e.from === placeholderId ? soleWorker.id : e.from;
          const newTo = e.to === placeholderId ? soleWorker.id : e.to;
          if (newFrom !== newTo) {
            upsertEdge(edges, { from: newFrom, to: newTo, kind: e.kind, label: e.label });
          }
        }
      }
      nodes.delete(placeholderId);
    }
  }
}

function applySysGraphConfigOverrides(
  config: SysGraphConfig,
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): void {
  // 1. Node overrides and custom nodes
  for (const ov of config.nodes) {
    if (ov.hidden) {
      nodes.delete(ov.id);
      for (const [eid, e] of Array.from(edges.entries())) {
        if (e.from === ov.id || e.to === ov.id) edges.delete(eid);
      }
      continue;
    }

    const existing = nodes.get(ov.id);
    if (existing) {
      nodes.set(
        ov.id,
        GraphNodeSchema.parse({
          ...existing,
          kind: ov.kind ?? existing.kind,
          subkind: ov.subkind ?? existing.subkind,
          tier: ov.tier ?? existing.tier,
          label: ov.label ?? existing.label,
          summary: ov.summary ?? existing.summary,
          parentId: ov.parentId ?? existing.parentId,
          repoId: ov.repoId ?? existing.repoId,
          tags: ov.tags ? Array.from(new Set([...existing.tags, ...ov.tags])) : existing.tags,
          metadata: { ...existing.metadata, ...(ov.metadata ?? {}) },
          source: 'merged',
        }),
      );
    } else {
      const kind = ov.kind ?? 'service';
      nodes.set(
        ov.id,
        GraphNodeSchema.parse({
          id: ov.id,
          kind,
          subkind: ov.subkind ?? 'custom',
          tier: ov.tier ?? defaultTierForKind(kind),
          label: ov.label ?? ov.id,
          summary: ov.summary,
          parentId: ov.parentId,
          repoId: ov.repoId,
          sourceLocation: ov.filePath ? { filePath: ov.filePath, repoId: ov.repoId } : undefined,
          tags: ov.tags ?? ['custom'],
          metadata: ov.metadata ?? {},
          source: 'config',
        }),
      );
    }
  }

  // 2. Semantic groups (match file relPaths via picomatch globs or explicit node IDs)
  for (const grp of config.groups) {
    const groupId = grp.id.startsWith('group:') ? grp.id : `group:${grp.id}`;
    const globPatterns = grp.members.filter((m) => !nodes.has(m));
    const isMatch = globPatterns.length > 0 ? picomatch(globPatterns, { dot: true }) : null;
    const explicitIds = new Set(grp.members.filter((m) => nodes.has(m)));

    let inferredParentId = grp.parentId;
    const matchedFiles: GraphNode[] = [];

    for (const n of nodes.values()) {
      if (n.id === groupId) continue;
      if (explicitIds.has(n.id)) {
        matchedFiles.push(n);
        continue;
      }
      if (n.kind === 'file' && isMatch) {
        const rel = (n.metadata.relPath as string | undefined) ?? n.sourceLocation?.filePath;
        if (rel && (!grp.repoId || n.repoId === grp.repoId) && isMatch(rel)) {
          matchedFiles.push(n);
        }
      }
    }

    if (!inferredParentId && matchedFiles.length > 0) {
      // Inherit the service ancestor of the first matched file
      const firstParent = matchedFiles[0]?.parentId
        ? nodes.get(matchedFiles[0].parentId)
        : undefined;
      inferredParentId =
        firstParent?.kind === 'service' ? firstParent.id : firstParent?.parentId;
    }

    nodes.set(
      groupId,
      GraphNodeSchema.parse({
        id: groupId,
        kind: 'group',
        subkind: 'semantic-domain',
        tier: 2,
        label: grp.label,
        summary: grp.summary,
        parentId: inferredParentId,
        repoId: grp.repoId ?? matchedFiles[0]?.repoId,
        tags: Array.from(new Set(['semantic-group', ...grp.tags])),
        source: nodes.has(groupId) ? 'merged' : 'config',
      }),
    );

    for (const child of matchedFiles) {
      child.parentId = groupId;
    }
  }

  // Remove auto-generated directory-module groups that lost all children after semantic re-grouping
  const activeParentIds = new Set<string>();
  for (const n of nodes.values()) {
    if (n.parentId) activeParentIds.add(n.parentId);
  }
  for (const [id, n] of Array.from(nodes.entries())) {
    if (n.kind === 'group' && n.subkind === 'directory-module' && !activeParentIds.has(id)) {
      nodes.delete(id);
    }
  }

  // 3. Custom edges
  for (const ce of config.edges) {
    const id = ce.id ?? `edge:custom:${ce.from}->${ce.to}:${ce.kind}`;
    edges.set(
      id,
      GraphEdgeSchema.parse({
        id,
        from: ce.from,
        to: ce.to,
        kind: ce.kind,
        label: ce.label,
        metadata: ce.summary ? { summary: ce.summary } : {},
        source: 'config',
      }),
    );
  }
}

function syncHierarchyAndLiftEdges(
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): void {
  // Rebuild clean `contains` edges strictly from `parentId`
  for (const [eid, e] of Array.from(edges.entries())) {
    if (e.kind === 'contains' || e.lifted) {
      edges.delete(eid);
    } else if (!nodes.has(e.from) || !nodes.has(e.to)) {
      edges.delete(eid);
    }
  }

  for (const n of nodes.values()) {
    if (n.parentId && nodes.has(n.parentId)) {
      upsertEdge(edges, { from: n.parentId, to: n.id, kind: 'contains' });
    } else if (n.parentId && !nodes.has(n.parentId)) {
      n.parentId = undefined;
    }
  }

  // Lift Tier 3 file -> file `imports` edges up to Tier 2 (group -> group) and Tier 1 (service -> service)
  const ancestorOfTier = (nodeId: string, targetTier: 1 | 2): string | null => {
    let cur = nodes.get(nodeId);
    const visited = new Set<string>();
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      if (cur.tier === targetTier) return cur.id;
      cur = cur.parentId ? nodes.get(cur.parentId) : undefined;
    }
    return null;
  };

  const liftedBuckets = new Map<
    string,
    { from: string; to: string; underlyingIds: string[] }
  >();

  for (const e of Array.from(edges.values())) {
    if (e.kind !== 'imports') continue;

    for (const tier of [2, 1] as const) {
      const ancFrom = ancestorOfTier(e.from, tier);
      const ancTo = ancestorOfTier(e.to, tier);
      if (ancFrom && ancTo && ancFrom !== ancTo) {
        const key = `${ancFrom}->${ancTo}:tier${tier}`;
        let bucket = liftedBuckets.get(key);
        if (!bucket) {
          bucket = { from: ancFrom, to: ancTo, underlyingIds: [] };
          liftedBuckets.set(key, bucket);
        }
        bucket.underlyingIds.push(e.id);
      }
    }
  }

  for (const bucket of liftedBuckets.values()) {
    const id = `edge:lifted:${bucket.from}->${bucket.to}:imports`;
    edges.set(
      id,
      GraphEdgeSchema.parse({
        id,
        from: bucket.from,
        to: bucket.to,
        kind: 'imports',
        label: bucket.underlyingIds.length > 1 ? `${bucket.underlyingIds.length} imports` : 'imports',
        weight: bucket.underlyingIds.length,
        lifted: true,
        underlyingEdgeIds: bucket.underlyingIds,
      }),
    );
  }
}

function upsertEdge(
  edges: Map<string, GraphEdge>,
  input: { from: string; to: string; kind: GraphEdge['kind']; label?: string },
): void {
  const id = `edge:${input.from}->${input.to}:${input.kind}${input.label ? `:${input.label}` : ''}`;
  if (!edges.has(id)) {
    edges.set(id, GraphEdgeSchema.parse({ id, ...input }));
  }
}

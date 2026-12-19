import path from 'node:path';
import {
  parseMcpNodeReference,
  type ConfigNodeOverride,
  type CustomEdgeConfig,
  type DiffMode,
  type GraphEdge,
  type GraphNode,
  type SemanticGroupConfig,
  type SysGraphConfig,
  type SystemGraph,
  type WorkspaceRoot,
} from '@sysgraph/schema';
import { assembleGraphFromFiles } from '../assembler/graph-assembler.js';
import { GitDiffer } from '../git/git-differ.js';
import { ConfigStore } from './config-store.js';
import { normalizeWorkspaceRoots, scanWorkspaceFiles } from './scanner.js';

export interface EngineOptions {
  rootPaths: string[];
  configPath?: string;
  initialDiffMode?: DiffMode;
  initialDiffBaseRef?: string;
}

export class SysGraphEngine {
  private readonly initialRootPaths: string[];
  private readonly configStore: ConfigStore;
  private readonly gitDiffer = new GitDiffer();
  private diffMode: DiffMode;
  private diffBaseRef?: string;
  private latestGraph: SystemGraph | null = null;
  private rebuildPromise: Promise<SystemGraph> | null = null;

  constructor(options: EngineOptions) {
    if (options.rootPaths.length === 0) {
      throw new Error('SysGraphEngine requires at least one workspace root path.');
    }
    this.initialRootPaths = options.rootPaths.map((p) => path.resolve(p));
    this.configStore = new ConfigStore(this.initialRootPaths[0]!, options.configPath);
    this.diffMode = options.initialDiffMode ?? 'working';
    this.diffBaseRef = options.initialDiffBaseRef;
  }

  getConfigStore(): ConfigStore {
    return this.configStore;
  }

  getPrimaryRoot(): string {
    return this.initialRootPaths[0]!;
  }

  getDiffState(): { mode: DiffMode; baseRef?: string } {
    return { mode: this.diffMode, baseRef: this.diffBaseRef };
  }

  async setDiffMode(mode: DiffMode, baseRef?: string): Promise<SystemGraph> {
    this.diffMode = mode;
    this.diffBaseRef = baseRef;
    return this.rebuild();
  }

  async getGraph(forceRebuild = false): Promise<SystemGraph> {
    if (!this.latestGraph || forceRebuild) {
      return this.rebuild();
    }
    return this.latestGraph;
  }

  async rebuild(): Promise<SystemGraph> {
    if (this.rebuildPromise) {
      return this.rebuildPromise;
    }
    this.rebuildPromise = (async () => {
      try {
        const config = await this.configStore.load();
        const roots = this.resolveRoots(config);
        const files = await scanWorkspaceFiles(roots, config.ignore);
        const baseGraph = await assembleGraphFromFiles({
          roots,
          files,
          config,
        });
        const diffedGraph = await this.gitDiffer.applyDiff(
          baseGraph,
          roots,
          config,
          this.diffMode,
          this.diffBaseRef,
        );
        this.latestGraph = diffedGraph;
        return diffedGraph;
      } finally {
        this.rebuildPromise = null;
      }
    })();
    return this.rebuildPromise;
  }

  private resolveRoots(config: SysGraphConfig): WorkspaceRoot[] {
    const extraPaths = (config.system?.repositories ?? []).map((r) =>
      path.isAbsolute(r.path) ? r.path : path.resolve(this.getPrimaryRoot(), r.path),
    );
    const normalized = normalizeWorkspaceRoots([...this.initialRootPaths, ...extraPaths]);
    // Preserve explicit repository IDs/labels from .sysgraph.yaml when paths match
    for (const repoCfg of config.system?.repositories ?? []) {
      const abs = path.isAbsolute(repoCfg.path)
        ? repoCfg.path
        : path.resolve(this.getPrimaryRoot(), repoCfg.path);
      const hit = normalized.find((r) => r.path === abs);
      if (hit) {
        hit.id = repoCfg.id;
        if (repoCfg.label) hit.name = repoCfg.label;
      }
    }
    return normalized;
  }

  // --- High-level Graph Queries (shared by MCP & REST) ---

  async getSystemOverview(maxTier: 0 | 1 | 2 = 2): Promise<{
    systemName?: string;
    systemDescription?: string;
    workspaceRoots: WorkspaceRoot[];
    diffMode: DiffMode;
    diffBaseRef?: string;
    stats: SystemGraph['stats'];
    nodes: Array<Pick<GraphNode, 'id' | 'kind' | 'subkind' | 'tier' | 'label' | 'summary' | 'parentId' | 'diffStatus' | 'childDiffCounts'>>;
    edges: Array<Pick<GraphEdge, 'id' | 'from' | 'to' | 'kind' | 'label' | 'weight' | 'lifted' | 'diffStatus'>>;
  }> {
    const graph = await this.getGraph();
    const visibleNodes = graph.nodes.filter((n) => n.tier <= maxTier);
    const visibleIds = new Set(visibleNodes.map((n) => n.id));
    const visibleEdges = graph.edges.filter(
      (e) => e.kind !== 'contains' && visibleIds.has(e.from) && visibleIds.has(e.to),
    );

    return {
      systemName: graph.systemName,
      systemDescription: graph.systemDescription,
      workspaceRoots: graph.workspaceRoots,
      diffMode: graph.diffMode,
      diffBaseRef: graph.diffBaseRef,
      stats: graph.stats,
      nodes: visibleNodes.map((n) => ({
        id: n.id,
        kind: n.kind,
        subkind: n.subkind,
        tier: n.tier,
        label: n.label,
        summary: n.summary,
        parentId: n.parentId,
        diffStatus: n.diffStatus,
        childDiffCounts: n.childDiffCounts,
      })),
      edges: visibleEdges.map((e) => ({
        id: e.id,
        from: e.from,
        to: e.to,
        kind: e.kind,
        label: e.label,
        weight: e.weight,
        lifted: e.lifted,
        diffStatus: e.diffStatus,
      })),
    };
  }

  async getNodeDetails(idOrUri: string): Promise<{
    node: GraphNode;
    parent?: GraphNode;
    children: Array<Pick<GraphNode, 'id' | 'kind' | 'tier' | 'label' | 'summary' | 'diffStatus'>>;
    incomingEdges: Array<{ edge: GraphEdge; sourceNode?: Pick<GraphNode, 'id' | 'kind' | 'label'> }>;
    outgoingEdges: Array<{ edge: GraphEdge; targetNode?: Pick<GraphNode, 'id' | 'kind' | 'label'> }>;
  } | null> {
    const graph = await this.getGraph();
    const targetId = parseMcpNodeReference(idOrUri);
    const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
    const node = nodeMap.get(targetId);
    if (!node) return null;

    const parent = node.parentId ? nodeMap.get(node.parentId) : undefined;
    const children = graph.nodes
      .filter((n) => n.parentId === node.id)
      .map((c) => ({
        id: c.id,
        kind: c.kind,
        tier: c.tier,
        label: c.label,
        summary: c.summary,
        diffStatus: c.diffStatus,
      }));

    const incomingEdges = graph.edges
      .filter((e) => e.to === node.id && e.kind !== 'contains')
      .map((edge) => {
        const s = nodeMap.get(edge.from);
        return {
          edge,
          sourceNode: s ? { id: s.id, kind: s.kind, label: s.label } : undefined,
        };
      });

    const outgoingEdges = graph.edges
      .filter((e) => e.from === node.id && e.kind !== 'contains')
      .map((edge) => {
        const t = nodeMap.get(edge.to);
        return {
          edge,
          targetNode: t ? { id: t.id, kind: t.kind, label: t.label } : undefined,
        };
      });

    return { node, parent, children, incomingEdges, outgoingEdges };
  }

  async getBlastRadius(
    idOrUri: string,
    maxDepth = 2,
  ): Promise<{
    rootNodeId: string;
    upstreamDependents: Array<{ nodeId: string; label: string; kind: string; distance: number; viaEdgeKind: string }>;
    downstreamDependencies: Array<{ nodeId: string; label: string; kind: string; distance: number; viaEdgeKind: string }>;
  } | null> {
    const graph = await this.getGraph();
    const rootId = parseMcpNodeReference(idOrUri);
    const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
    const rootNode = nodeMap.get(rootId);
    if (!rootNode) return null;

    const activeEdges = graph.edges.filter(
      (e) => e.kind !== 'contains' && !e.lifted,
    );
    // Also include lifted edges when starting from a Tier 1 / Tier 2 container node
    const traversalEdges =
      rootNode.tier < 3
        ? graph.edges.filter((e) => e.kind !== 'contains')
        : activeEdges;

    const bfs = (direction: 'upstream' | 'downstream') => {
      const results: Array<{
        nodeId: string;
        label: string;
        kind: string;
        distance: number;
        viaEdgeKind: string;
      }> = [];
      const visited = new Set<string>([rootId]);
      const queue: Array<{ id: string; depth: number }> = [{ id: rootId, depth: 0 }];

      while (queue.length > 0) {
        const current = queue.shift()!;
        if (current.depth >= maxDepth) continue;

        for (const edge of traversalEdges) {
          const matches =
            direction === 'upstream' ? edge.to === current.id : edge.from === current.id;
          if (!matches) continue;
          const neighborId = direction === 'upstream' ? edge.from : edge.to;
          if (visited.has(neighborId)) continue;
          const neighbor = nodeMap.get(neighborId);
          if (!neighbor) continue;
          // Stay at comparable or higher architectural tiers when starting from containers
          if (rootNode.tier <= 2 && neighbor.tier === 3) continue;

          visited.add(neighborId);
          const dist = current.depth + 1;
          results.push({
            nodeId: neighbor.id,
            label: neighbor.label,
            kind: neighbor.kind,
            distance: dist,
            viaEdgeKind: edge.kind,
          });
          queue.push({ id: neighbor.id, depth: dist });
        }
      }
      return results;
    };

    return {
      rootNodeId: rootId,
      upstreamDependents: bfs('upstream'),
      downstreamDependencies: bfs('downstream'),
    };
  }

  async getArchitecturalDiff(mode?: DiffMode, baseRef?: string): Promise<{
    diffMode: DiffMode;
    diffBaseRef?: string;
    diffCounts: SystemGraph['stats']['diffCounts'];
    changedNodes: Array<Pick<GraphNode, 'id' | 'kind' | 'tier' | 'label' | 'diffStatus' | 'diffSummary'>>;
    changedEdges: Array<Pick<GraphEdge, 'id' | 'from' | 'to' | 'kind' | 'label' | 'lifted' | 'diffStatus' | 'diffSummary'>>;
  }> {
    if (mode && (mode !== this.diffMode || baseRef !== this.diffBaseRef)) {
      await this.setDiffMode(mode, baseRef);
    }
    const graph = await this.getGraph();
    return {
      diffMode: graph.diffMode,
      diffBaseRef: graph.diffBaseRef,
      diffCounts: graph.stats.diffCounts,
      changedNodes: graph.nodes
        .filter((n) => n.diffStatus !== 'unchanged')
        .map((n) => ({
          id: n.id,
          kind: n.kind,
          tier: n.tier,
          label: n.label,
          diffStatus: n.diffStatus,
          diffSummary: n.diffSummary,
        })),
      changedEdges: graph.edges
        .filter((e) => e.kind !== 'contains' && e.diffStatus !== 'unchanged')
        .map((e) => ({
          id: e.id,
          from: e.from,
          to: e.to,
          kind: e.kind,
          label: e.label,
          lifted: e.lifted,
          diffStatus: e.diffStatus,
          diffSummary: e.diffSummary,
        })),
    };
  }

  // --- Config Mutations (triggering immediate graph rebuild) ---

  async upsertSemanticGroup(group: SemanticGroupConfig): Promise<SystemGraph> {
    await this.configStore.upsertSemanticGroup(group);
    return this.rebuild();
  }

  async annotateNode(override: ConfigNodeOverride): Promise<SystemGraph> {
    await this.configStore.annotateNode(override);
    return this.rebuild();
  }

  async upsertCustomEdge(edge: CustomEdgeConfig): Promise<SystemGraph> {
    await this.configStore.upsertCustomEdge(edge);
    return this.rebuild();
  }

  async removeOverride(targetId: string): Promise<{ removed: boolean; graph: SystemGraph }> {
    const { removed } = await this.configStore.removeOverride(targetId);
    const graph = await this.rebuild();
    return { removed, graph };
  }

  async savePosition(nodeId: string, x: number, y: number): Promise<void> {
    await this.configStore.savePosition(nodeId, x, y);
    if (this.latestGraph) {
      this.latestGraph.positions[nodeId] = { x: Math.round(x), y: Math.round(y) };
    }
  }
}

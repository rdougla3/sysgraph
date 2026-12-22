import type {
  DiffStatus,
  EdgeKind,
  GraphEdge,
  GraphNode,
  SystemGraph,
  ZoomTier,
} from '@sysgraph/schema';

export const ZOOM_THRESHOLD_TIER_2 = 0.48;
export const ZOOM_THRESHOLD_TIER_3 = 0.96;
/** Above this visible node count, bundle cross-module file edges at module borders to prevent 5,000-wire SVG hairballs */
export const DENSE_GRAPH_EDGE_BUNDLE_THRESHOLD = 160;

export interface SemanticProjectionOptions {
  graph: SystemGraph;
  /** Single source of truth: exact set of container node IDs currently divided/expanded */
  expandedIds: ReadonlySet<string>;
  /** Optional drilled-down container node ID (double-click isolation) */
  drillRootId: string | null;
  /** Filter view to changed nodes + ancestors + immediate peers */
  changedOnly: boolean;
  /** Optional 2-hop blast radius spotlight root */
  blastRadiusRootId: string | null;
}

export interface ProjectedNode {
  node: GraphNode;
  isExpandedContainer: boolean;
  directChildCount: number;
  hiddenFileCount: number;
  /** Only set when rendered inside an expanded parent compound node */
  renderedParentId?: string;
}

export interface ProjectedEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  label?: string;
  weight: number;
  diffStatus: DiffStatus;
  underlyingEdgeIds: string[];
}

export interface ProjectedSubgraph {
  nodes: ProjectedNode[];
  edges: ProjectedEdge[];
  breadcrumbs: Array<{ id: string | null; label: string }>;
  effectiveMaxTier: ZoomTier;
}

export interface ToolbarTierSummary {
  /** Which global floor preset best describes the current canvas (1=Infra&Services, 2=Modules, 3=Files) */
  baseTier: 1 | 2 | 3;
  /** Count of extra containers locally divided deeper than baseTier via Focal Mitosis */
  focalSplitCount: number;
}

export function zoomToLodTier(zoom: number): 1 | 2 | 3 {
  if (zoom < ZOOM_THRESHOLD_TIER_2) return 1;
  if (zoom < ZOOM_THRESHOLD_TIER_3) return 2;
  return 3;
}

/**
 * Compute the uniform `expandedIds` set for one of the 3 global toolbar floor presets.
 */
export function computePresetExpandedIds(
  graph: SystemGraph,
  presetTier: 1 | 2 | 3,
  drillRootId: string | null = null,
): Set<string> {
  const childrenCount = new Map<string, number>();
  const nodeMap = new Map<string, GraphNode>();
  for (const n of graph.nodes) {
    nodeMap.set(n.id, n);
    if (n.parentId) {
      childrenCount.set(n.parentId, (childrenCount.get(n.parentId) ?? 0) + 1);
    }
  }

  const isDescendantOf = (nodeId: string, ancestorId: string): boolean => {
    let cur = nodeMap.get(nodeId);
    const seen = new Set<string>();
    while (cur?.parentId && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.parentId === ancestorId) return true;
      cur = nodeMap.get(cur.parentId);
    }
    return false;
  };

  const inScope = (n: GraphNode): boolean =>
    !drillRootId || n.id === drillRootId || isDescendantOf(n.id, drillRootId);

  const next = new Set<string>();
  if (presetTier === 1) {
    if (drillRootId && (childrenCount.get(drillRootId) ?? 0) > 0) {
      const rootNode = nodeMap.get(drillRootId);
      if (rootNode && rootNode.tier < 1) next.add(drillRootId);
    }
    return next;
  }

  // Tier 2 (Modules) & Tier 3 (Files): expand all Tier 0 & Tier 1 containers that have children
  for (const n of graph.nodes) {
    if (!inScope(n)) continue;
    if ((childrenCount.get(n.id) ?? 0) === 0) continue;
    if (n.tier <= 1) {
      next.add(n.id);
    }
  }

  if (presetTier === 3) {
    for (const n of graph.nodes) {
      if (!inScope(n)) continue;
      if (n.tier === 2 && (childrenCount.get(n.id) ?? 0) > 0) {
        next.add(n.id);
      }
    }
  }

  return next;
}

/**
 * Derive which toolbar tier preset is active and how many extra focal splits exist above that floor.
 */
export function deriveToolbarTierSummary(
  graph: SystemGraph,
  expandedIds: ReadonlySet<string>,
  drillRootId: string | null = null,
): ToolbarTierSummary {
  const childrenCount = new Map<string, number>();
  const nodeMap = new Map<string, GraphNode>();
  for (const n of graph.nodes) {
    nodeMap.set(n.id, n);
    if (n.parentId) {
      childrenCount.set(n.parentId, (childrenCount.get(n.parentId) ?? 0) + 1);
    }
  }

  const isDescendantOf = (nodeId: string, ancestorId: string): boolean => {
    let cur = nodeMap.get(nodeId);
    const seen = new Set<string>();
    while (cur?.parentId && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.parentId === ancestorId) return true;
      cur = nodeMap.get(cur.parentId);
    }
    return false;
  };

  const inScope = (n: GraphNode): boolean =>
    !drillRootId || n.id === drillRootId || isDescendantOf(n.id, drillRootId);

  const expandableServices = graph.nodes.filter(
    (n) => inScope(n) && n.tier <= 1 && (childrenCount.get(n.id) ?? 0) > 0,
  );
  const expandableGroups = graph.nodes.filter(
    (n) => inScope(n) && n.tier === 2 && (childrenCount.get(n.id) ?? 0) > 0,
  );

  const openServices = expandableServices.filter((n) => expandedIds.has(n.id)).length;
  const openGroups = expandableGroups.filter((n) => expandedIds.has(n.id)).length;

  const allServicesOpen =
    expandableServices.length === 0 || openServices === expandableServices.length;
  const allGroupsOpen =
    expandableGroups.length > 0 && openGroups === expandableGroups.length;

  if (allServicesOpen && allGroupsOpen) {
    return { baseTier: 3, focalSplitCount: 0 };
  }
  if (allServicesOpen && expandableServices.length > 0) {
    return { baseTier: 2, focalSplitCount: openGroups };
  }
  if (expandableServices.length === 0 && openGroups > 0 && !allGroupsOpen) {
    return { baseTier: 2, focalSplitCount: openGroups };
  }
  return { baseTier: 1, focalSplitCount: openServices + openGroups };
}

export function computeVisibleSubgraph(opts: SemanticProjectionOptions): ProjectedSubgraph {
  const {
    graph,
    expandedIds,
    drillRootId,
    changedOnly,
    blastRadiusRootId,
  } = opts;

  const nodeMap = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  const childrenByParent = new Map<string, GraphNode[]>();
  for (const n of graph.nodes) {
    if (n.parentId && nodeMap.has(n.parentId)) {
      const list = childrenByParent.get(n.parentId) ?? [];
      list.push(n);
      childrenByParent.set(n.parentId, list);
    }
  }

  // Build breadcrumbs from drillRootId upward
  const breadcrumbs: Array<{ id: string | null; label: string }> = [
    { id: null, label: graph.systemName || 'System' },
  ];
  const validDrillRoot = drillRootId && nodeMap.has(drillRootId) ? nodeMap.get(drillRootId)! : null;
  if (validDrillRoot) {
    const chain: GraphNode[] = [];
    let cur: GraphNode | undefined = validDrillRoot;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift(cur);
      cur = cur.parentId ? nodeMap.get(cur.parentId) : undefined;
    }
    for (const c of chain) {
      breadcrumbs.push({ id: c.id, label: c.label });
    }
  }

  const isDescendantOf = (nodeId: string, ancestorId: string): boolean => {
    let cur = nodeMap.get(nodeId);
    const seen = new Set<string>();
    while (cur && cur.parentId && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.parentId === ancestorId) return true;
      cur = nodeMap.get(cur.parentId);
    }
    return false;
  };

  const shouldContainerExpand = (container: GraphNode): boolean => {
    const kids = childrenByParent.get(container.id);
    if (!kids || kids.length === 0) return false;
    return expandedIds.has(container.id);
  };

  const rootCandidates = validDrillRoot
    ? [validDrillRoot]
    : graph.nodes.filter((n) => !n.parentId || !nodeMap.has(n.parentId));

  const visibleNodeMap = new Map<string, ProjectedNode>();
  let deepestTier: ZoomTier = 1;

  const visitNode = (node: GraphNode, renderedParentId?: string) => {
    if (node.tier > deepestTier) {
      deepestTier = node.tier;
    }
    const kids = childrenByParent.get(node.id) ?? [];
    const expand = shouldContainerExpand(node);
    const hiddenFileCount = !expand
      ? countDescendantFiles(node.id, childrenByParent)
      : 0;

    visibleNodeMap.set(node.id, {
      node,
      isExpandedContainer: expand,
      directChildCount: kids.length,
      hiddenFileCount,
      renderedParentId,
    });

    if (expand) {
      for (const child of kids) {
        visitNode(child, node.id);
      }
    }
  };

  for (const root of rootCandidates) {
    visitNode(root, undefined);
  }

  // When drilled into a container, include 1-hop external peer nodes (collapsed) for cross-boundary context
  if (validDrillRoot) {
    for (const edge of graph.edges) {
      if (edge.kind === 'contains' || edge.lifted) continue;
      const fromIn = visibleNodeMap.has(edge.from) || isDescendantOf(edge.from, validDrillRoot.id);
      const toIn = visibleNodeMap.has(edge.to) || isDescendantOf(edge.to, validDrillRoot.id);
      if (fromIn && !toIn) {
        const peer = resolvePeerSummaryNode(edge.to, nodeMap, validDrillRoot.tier);
        if (peer && !visibleNodeMap.has(peer.id)) {
          visibleNodeMap.set(peer.id, {
            node: peer,
            isExpandedContainer: false,
            directChildCount: (childrenByParent.get(peer.id) ?? []).length,
            hiddenFileCount: countDescendantFiles(peer.id, childrenByParent),
          });
        }
      } else if (toIn && !fromIn) {
        const peer = resolvePeerSummaryNode(edge.from, nodeMap, validDrillRoot.tier);
        if (peer && !visibleNodeMap.has(peer.id)) {
          visibleNodeMap.set(peer.id, {
            node: peer,
            isExpandedContainer: false,
            directChildCount: (childrenByParent.get(peer.id) ?? []).length,
            hiddenFileCount: countDescendantFiles(peer.id, childrenByParent),
          });
        }
      }
    }
  }

  if (changedOnly) {
    const keepIds = new Set<string>();
    for (const pn of visibleNodeMap.values()) {
      if (pn.node.diffStatus !== 'unchanged') {
        keepIds.add(pn.node.id);
        let anc = pn.renderedParentId;
        while (anc) {
          keepIds.add(anc);
          anc = visibleNodeMap.get(anc)?.renderedParentId;
        }
      }
    }
    for (const id of Array.from(visibleNodeMap.keys())) {
      if (!keepIds.has(id)) visibleNodeMap.delete(id);
    }
  }

  if (blastRadiusRootId && nodeMap.has(blastRadiusRootId)) {
    const allowed = computeTwoHopNeighborhood(blastRadiusRootId, graph, visibleNodeMap, nodeMap);
    for (const id of Array.from(visibleNodeMap.keys())) {
      if (!allowed.has(id)) visibleNodeMap.delete(id);
    }
  }

  const projectedEdges = projectEdgesToVisibleAncestors(graph.edges, visibleNodeMap, nodeMap);

  return {
    nodes: Array.from(visibleNodeMap.values()),
    edges: projectedEdges,
    breadcrumbs,
    effectiveMaxTier: deepestTier,
  };
}

function findDeepestVisibleAncestor(
  nodeId: string,
  visibleNodeMap: Map<string, ProjectedNode>,
  nodeMap: Map<string, GraphNode>,
): string | null {
  let curId: string | undefined = nodeId;
  const seen = new Set<string>();
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    if (visibleNodeMap.has(curId)) return curId;
    curId = nodeMap.get(curId)?.parentId;
  }
  return null;
}

function projectEdgesToVisibleAncestors(
  allEdges: GraphEdge[],
  visibleNodeMap: Map<string, ProjectedNode>,
  nodeMap: Map<string, GraphNode>,
): ProjectedEdge[] {
  const buckets = new Map<string, ProjectedEdge>();
  const bundleCrossContainerFileEdges =
    visibleNodeMap.size > DENSE_GRAPH_EDGE_BUNDLE_THRESHOLD;

  for (const edge of allEdges) {
    if (edge.kind === 'contains' || edge.lifted) continue;

    let visFrom = findDeepestVisibleAncestor(edge.from, visibleNodeMap, nodeMap);
    let visTo = findDeepestVisibleAncestor(edge.to, visibleNodeMap, nodeMap);
    if (!visFrom || !visTo || visFrom === visTo) continue;

    // In dense global Files views (>160 visible nodes), keep intra-module file->file wires crisp
    // while bundling cross-module file wires onto their visible parent module containers!
    if (bundleCrossContainerFileEdges) {
      const pnFrom = visibleNodeMap.get(visFrom);
      const pnTo = visibleNodeMap.get(visTo);
      if (pnFrom && pnTo && pnFrom.renderedParentId !== pnTo.renderedParentId) {
        if (pnFrom.node.tier === 3 && pnFrom.renderedParentId) {
          visFrom = pnFrom.renderedParentId;
        }
        if (pnTo.node.tier === 3 && pnTo.renderedParentId) {
          visTo = pnTo.renderedParentId;
        }
        if (visFrom === visTo) continue;
      }
    }

    if (
      isRenderedAncestor(visFrom, visTo, visibleNodeMap) ||
      isRenderedAncestor(visTo, visFrom, visibleNodeMap)
    ) {
      continue;
    }

    const key = `${visFrom}->${visTo}:${edge.kind}`;
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        id: `proj:${key}`,
        from: visFrom,
        to: visTo,
        kind: edge.kind,
        label: edge.label,
        weight: edge.weight ?? 1,
        diffStatus: edge.diffStatus,
        underlyingEdgeIds: [edge.id],
      });
    } else {
      existing.weight += edge.weight ?? 1;
      existing.underlyingEdgeIds.push(edge.id);
      existing.diffStatus = mergeDiffStatusPriority(existing.diffStatus, edge.diffStatus);
      if (existing.kind === 'imports' && existing.weight > 1) {
        existing.label = `${existing.weight} imports`;
      } else if (existing.kind === 'calls' && existing.weight > 1) {
        if (!existing.label || existing.label !== edge.label) {
          existing.label = `${existing.weight} HTTP calls`;
        }
      } else if (existing.kind === 'injects' && existing.weight > 1) {
        if (!existing.label || existing.label !== edge.label) {
          existing.label = `${existing.weight} DI bindings`;
        }
      } else if (existing.kind === 'routes_to' && existing.weight > 1) {
        if (!existing.label || existing.label !== edge.label) {
          existing.label = `${existing.weight} wire streams`;
        }
      }
    }
  }

  return Array.from(buckets.values());
}

function isRenderedAncestor(
  candidateAncestorId: string,
  nodeId: string,
  visibleNodeMap: Map<string, ProjectedNode>,
): boolean {
  let cur = visibleNodeMap.get(nodeId)?.renderedParentId;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (cur === candidateAncestorId) return true;
    cur = visibleNodeMap.get(cur)?.renderedParentId;
  }
  return false;
}

function mergeDiffStatusPriority(a: DiffStatus, b: DiffStatus): DiffStatus {
  if (a === 'added' || b === 'added') return 'added';
  if (a === 'modified' || b === 'modified') return 'modified';
  if (a === 'removed' || b === 'removed') return 'removed';
  return 'unchanged';
}

function resolvePeerSummaryNode(
  nodeId: string,
  nodeMap: Map<string, GraphNode>,
  targetTier: ZoomTier,
): GraphNode | null {
  let cur = nodeMap.get(nodeId);
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.tier <= Math.max(1, targetTier) || !cur.parentId) {
      return cur;
    }
    cur = nodeMap.get(cur.parentId);
  }
  return null;
}

function countDescendantFiles(
  nodeId: string,
  childrenByParent: Map<string, GraphNode[]>,
): number {
  let total = 0;
  const stack = [...(childrenByParent.get(nodeId) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.kind === 'file') total += 1;
    const kids = childrenByParent.get(cur.id);
    if (kids) stack.push(...kids);
  }
  return total;
}

function computeTwoHopNeighborhood(
  rootId: string,
  graph: SystemGraph,
  visibleNodeMap: Map<string, ProjectedNode>,
  nodeMap: Map<string, GraphNode>,
): Set<string> {
  const startVis = findDeepestVisibleAncestor(rootId, visibleNodeMap, nodeMap);
  if (!startVis) return new Set(visibleNodeMap.keys());

  const edges = projectEdgesToVisibleAncestors(graph.edges, visibleNodeMap, nodeMap);
  const keep = new Set<string>([startVis]);
  let frontier = [startVis];

  for (let hop = 0; hop < 2; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const e of edges) {
        if (e.from === id && !keep.has(e.to)) {
          keep.add(e.to);
          next.push(e.to);
        } else if (e.to === id && !keep.has(e.from)) {
          keep.add(e.from);
          next.push(e.from);
        }
      }
    }
    frontier = next;
  }

  for (const id of Array.from(keep)) {
    let anc = visibleNodeMap.get(id)?.renderedParentId;
    while (anc) {
      keep.add(anc);
      anc = visibleNodeMap.get(anc)?.renderedParentId;
    }
  }
  return keep;
}

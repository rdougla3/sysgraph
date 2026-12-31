import ELK, { type ElkExtendedEdge, type ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { DiffStatus, EdgeKind, GraphNode, NodeKind } from '@sysgraph/schema';
import type { ProjectedEdge, ProjectedNode, ProjectedSubgraph } from './semanticZoom.js';

const elk = new ELK();

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

export interface SceneNodeLayout {
  id: string;
  parentId?: string;
  depth: number;
  /** Position relative to parentId (or world coordinates when parentId is undefined) */
  x: number;
  y: number;
  width: number;
  height: number;
  projected: ProjectedNode;
  accentRgb: [number, number, number];
  summaryText?: string;
  footerText: string;
}

export interface SceneEdgeLayout {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  label?: string;
  weight: number;
  diffStatus: DiffStatus;
  underlyingEdgeIds: string[];
}

export interface SceneLayoutResult {
  nodes: SceneNodeLayout[];
  edges: SceneEdgeLayout[];
}

const LEAF_WIDTHS: Record<string, number> = {
  deployment_target: 260,
  pipeline: 255,
  service: 265,
  database: 255,
  external_api: 240,
  group: 245,
  entrypoint: 235,
  file: 225,
};

const KIND_ACCENT_RGB: Record<NodeKind, [number, number, number]> = {
  deployment_target: [0.388, 0.4, 0.945],  // #6366f1
  pipeline: [0.545, 0.361, 0.965],         // #8b5cf6
  service: [0.055, 0.647, 0.914],          // #0ea5e9
  database: [0.078, 0.722, 0.651],         // #14b8a6
  external_api: [0.925, 0.282, 0.6],       // #ec4899
  group: [0.961, 0.62, 0.043],             // #f59e0b
  entrypoint: [0.133, 0.773, 0.369],       // #22c55e
  file: [0.392, 0.455, 0.545],             // #64748b
};

export function kindAccentRgb(kind: NodeKind): [number, number, number] {
  return KIND_ACCENT_RGB[kind] ?? [0.392, 0.455, 0.545];
}

export function getVisibleCardSummary(node: GraphNode): string | undefined {
  const s = node.summary?.trim();
  if (!s) return undefined;
  if (node.kind === 'file' && s === node.sourceLocation?.filePath) {
    return undefined;
  }
  return s;
}

export function getVisibleCardFooter(pn: ProjectedNode): string {
  if (pn.directChildCount > 0) {
    return `${pn.directChildCount} items${pn.hiddenFileCount > 0 ? ` • ${pn.hiddenFileCount} files` : ''}`;
  }
  if (pn.node.sourceLocation?.filePath) {
    return pn.node.sourceLocation.filePath.split('/').slice(-2).join('/');
  }
  return '';
}

export function getLeafDimensions(node: GraphNode): { width: number; height: number } {
  const width = LEAF_WIDTHS[node.kind] ?? 245;
  const summary = getVisibleCardSummary(node);
  if (!summary) {
    return { width, height: 94 };
  }
  return { width, height: summary.length > 34 ? 134 : 118 };
}

const CONTAINER_PAD = { top: 54, left: 22, bottom: 22, right: 22 };
const GRID_GAP_X = 20;
const GRID_GAP_Y = 18;

interface PositionedSubtree {
  id: string;
  width: number;
  height: number;
  children: Array<{
    subtree: PositionedSubtree;
    x: number;
    y: number;
  }>;
}

interface CachedContainerBox {
  width: number;
  height: number;
  positions: Map<string, { x: number; y: number }>;
}

const containerLayoutCache = new Map<string, CachedContainerBox>();

export async function computeSceneLayout(
  subgraph: ProjectedSubgraph,
  savedPositions: Record<string, { x: number; y: number }> = {},
): Promise<SceneLayoutResult> {
  if (subgraph.nodes.length === 0) {
    return { nodes: [], edges: [] };
  }

  const pnMap = new Map(subgraph.nodes.map((p) => [p.node.id, p]));
  const childrenByParent = new Map<string | undefined, ProjectedNode[]>();
  for (const pn of subgraph.nodes) {
    const key = pn.renderedParentId;
    const list = childrenByParent.get(key) ?? [];
    list.push(pn);
    childrenByParent.set(key, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.node.id.localeCompare(b.node.id));
  }

  const sceneNodes: SceneNodeLayout[] = [];

  const emitNode = (
    pn: ProjectedNode,
    x: number,
    y: number,
    width: number,
    height: number,
    depth: number,
    parentId?: string,
  ) => {
    const saved = !parentId ? savedPositions[pn.node.id] : undefined;
    const finalX = saved ? saved.x : Math.round(x);
    const finalY = saved ? saved.y : Math.round(y);
    const finalW = Math.round(width);
    const finalH = Math.round(height);

    sceneNodes.push({
      id: pn.node.id,
      parentId,
      depth,
      x: finalX,
      y: finalY,
      width: finalW,
      height: finalH,
      projected: pn,
      accentRgb: kindAccentRgb(pn.node.kind),
      summaryText: pn.isExpandedContainer ? undefined : getVisibleCardSummary(pn.node),
      footerText: pn.isExpandedContainer ? '' : getVisibleCardFooter(pn),
    });
  };

  const internalEdgesByParent = collectSiblingInternalEdges(subgraph, pnMap);

  const layoutSubtreeBottomUp = async (pn: ProjectedNode): Promise<PositionedSubtree> => {
    const kids = childrenByParent.get(pn.node.id) ?? [];
    if (kids.length === 0 || !pn.isExpandedContainer) {
      const dim = getLeafDimensions(pn.node);
      return { id: pn.node.id, width: dim.width, height: dim.height, children: [] };
    }

    const childSubtrees = await Promise.all(kids.map(layoutSubtreeBottomUp));
    const internalEdges = internalEdgesByParent.get(pn.node.id) ?? [];
    const box = await layoutContainerChildrenCached(pn.node.id, childSubtrees, internalEdges, true);

    return {
      id: pn.node.id,
      width: box.width,
      height: box.height,
      children: childSubtrees.map((sub) => {
        const pos = box.positions.get(sub.id) ?? { x: CONTAINER_PAD.left, y: CONTAINER_PAD.top };
        return { subtree: sub, x: pos.x, y: pos.y };
      }),
    };
  };

  const rootProjected = childrenByParent.get(undefined) ?? [];
  const rootSubtrees = await Promise.all(rootProjected.map(layoutSubtreeBottomUp));
  const topEdges = internalEdgesByParent.get(undefined) ?? [];
  const rootBox = await layoutContainerChildrenCached('__ROOT__', rootSubtrees, topEdges, false);

  const emitPreOrder = (
    item: { subtree: PositionedSubtree; x: number; y: number },
    depth: number,
    parentId?: string,
  ) => {
    const pn = pnMap.get(item.subtree.id);
    if (pn) {
      emitNode(pn, item.x, item.y, item.subtree.width, item.subtree.height, depth, parentId);
    }
    for (const child of item.subtree.children) {
      emitPreOrder(child, depth + 1, item.subtree.id);
    }
  };

  for (const sub of rootSubtrees) {
    const pos = rootBox.positions.get(sub.id) ?? { x: 0, y: 0 };
    emitPreOrder({ subtree: sub, x: pos.x, y: pos.y }, 0, undefined);
  }

  const sceneEdges: SceneEdgeLayout[] = subgraph.edges.map((pe: ProjectedEdge) => ({
    id: pe.id,
    from: pe.from,
    to: pe.to,
    kind: pe.kind,
    label: pe.label,
    weight: pe.weight,
    diffStatus: pe.diffStatus,
    underlyingEdgeIds: pe.underlyingEdgeIds,
  }));

  return { nodes: sceneNodes, edges: sceneEdges };
}

interface SiblingInternalEdge {
  from: string;
  to: string;
  maxLabelLen: number;
  weight: number;
}

function collectSiblingInternalEdges(
  subgraph: ProjectedSubgraph,
  pnMap: Map<string, ProjectedNode>,
): Map<string | undefined, SiblingInternalEdge[]> {
  const ancestorChain = (id: string): string[] => {
    const chain: string[] = [];
    let cur: string | undefined = id;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      chain.unshift(cur);
      cur = pnMap.get(cur)?.renderedParentId;
    }
    return chain;
  };

  const edgeByParentAndPair = new Map<string | undefined, Map<string, SiblingInternalEdge>>();

  for (const e of subgraph.edges) {
    const chainA = ancestorChain(e.from);
    const chainB = ancestorChain(e.to);
    if (chainA.length === 0 || chainB.length === 0) continue;

    let divergeIdx = 0;
    const minLen = Math.min(chainA.length, chainB.length);
    while (divergeIdx < minLen && chainA[divergeIdx] === chainB[divergeIdx]) {
      divergeIdx++;
    }
    if (divergeIdx >= minLen) continue;

    const childFrom = chainA[divergeIdx]!;
    const childTo = chainB[divergeIdx]!;
    if (childFrom === childTo) continue;

    const sharedParentId = divergeIdx === 0 ? undefined : chainA[divergeIdx - 1];
    const key = `${childFrom}->${childTo}`;
    const labelLen = e.label ? e.label.length : 0;

    let mapForParent = edgeByParentAndPair.get(sharedParentId);
    if (!mapForParent) {
      mapForParent = new Map();
      edgeByParentAndPair.set(sharedParentId, mapForParent);
    }
    const existing = mapForParent.get(key);
    if (!existing) {
      mapForParent.set(key, {
        from: childFrom,
        to: childTo,
        maxLabelLen: labelLen,
        weight: e.weight ?? 1,
      });
    } else {
      existing.maxLabelLen = Math.max(existing.maxLabelLen, labelLen);
      existing.weight += e.weight ?? 1;
    }
  }

  const out = new Map<string | undefined, SiblingInternalEdge[]>();
  for (const [pid, pairMap] of edgeByParentAndPair.entries()) {
    const list = Array.from(pairMap.values()).sort(
      (a, b) => b.weight - a.weight || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
    );
    out.set(pid, list);
  }

  return out;
}

async function layoutContainerChildrenCached(
  containerId: string,
  children: PositionedSubtree[],
  internalEdges: SiblingInternalEdge[],
  includeContainerPadding: boolean,
): Promise<CachedContainerBox> {
  const maxLabelLen = internalEdges.reduce((m, e) => Math.max(m, e.maxLabelLen), 0);
  const directedSet = new Set(internalEdges.map((e) => `${e.from}->${e.to}`));
  const hasBidirectionalPair = internalEdges.some((e) => directedSet.has(`${e.to}->${e.from}`));

  const baseNodeNode = includeContainerPadding ? 22 : 34;
  // Give a clean horizontal return channel between vertically stacked siblings when a bidirectional loop exists
  const nodeNodeSpacing = hasBidirectionalPair
    ? includeContainerPadding
      ? 38
      : 48
    : baseNodeNode;

  const baseBetweenLayers = includeContainerPadding ? 42 : 72;
  const betweenLayersSpacing =
    maxLabelLen > 0
      ? Math.max(
          baseBetweenLayers,
          Math.min(
            includeContainerPadding ? 152 : 180,
            Math.round(Math.min(maxLabelLen, 26) * 5.8 + 42),
          ),
        )
      : baseBetweenLayers;

  const childSig = children.map((c) => `${c.id}:${c.width}x${c.height}`).join(',');
  const edgeSig = internalEdges.map((e) => `${e.from}>${e.to}`).join(',');
  const cacheKey = `${containerId}|${includeContainerPadding ? 1 : 0}|${nodeNodeSpacing}:${betweenLayersSpacing}|${childSig}|${edgeSig}`;

  const hit = containerLayoutCache.get(cacheKey);
  if (hit) return hit;

  const pad = includeContainerPadding
    ? CONTAINER_PAD
    : { top: 0, left: 0, bottom: 0, right: 0 };

  const connectedIds = new Set<string>();
  for (const e of internalEdges) {
    connectedIds.add(e.from);
    connectedIds.add(e.to);
  }

  const connectedChildren = children.filter((c) => connectedIds.has(c.id));
  const singletonChildren = children.filter((c) => !connectedIds.has(c.id));

  const packSingletonsInGrid = includeContainerPadding && singletonChildren.length >= 4;
  const elkTargetChildren = packSingletonsInGrid ? connectedChildren : children;

  const positions = new Map<string, { x: number; y: number }>();
  let contentWidth = 0;
  let contentHeight = 0;

  if (elkTargetChildren.length > 0) {
    const elkEdges: ElkExtendedEdge[] = internalEdges.map((e, idx) => ({
      id: `ie_${idx}`,
      sources: [e.from],
      targets: [e.to],
    }));

    const elkGraph: ElkNode = {
      id: containerId,
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': 'RIGHT',
        'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
        'elk.padding': '[top=0,left=0,bottom=0,right=0]',
        'elk.spacing.nodeNode': String(nodeNodeSpacing),
        'elk.layered.spacing.nodeNodeBetweenLayers': String(betweenLayersSpacing),
      },
      children: elkTargetChildren.map((c) => ({
        id: c.id,
        width: c.width,
        height: c.height,
      })),
      edges: elkEdges,
    };

    const laid = await elk.layout(elkGraph);
    for (const lc of laid.children ?? []) {
      const lx = pad.left + (lc.x ?? 0);
      const ly = pad.top + (lc.y ?? 0);
      positions.set(lc.id, { x: lx, y: ly });
      contentWidth = Math.max(contentWidth, (lc.x ?? 0) + (lc.width ?? 0));
      contentHeight = Math.max(contentHeight, (lc.y ?? 0) + (lc.height ?? 0));
    }
  }

  if (packSingletonsInGrid && singletonChildren.length > 0) {
    const cols = Math.max(2, Math.ceil(Math.sqrt(singletonChildren.length * 1.35)));
    const gridStartY = pad.top + (contentHeight > 0 ? contentHeight + 26 : 0);

    let rowY = gridStartY;
    for (let r = 0; r < Math.ceil(singletonChildren.length / cols); r++) {
      const rowItems = singletonChildren.slice(r * cols, (r + 1) * cols);
      let colX = pad.left;
      let rowMaxH = 0;
      for (const item of rowItems) {
        positions.set(item.id, { x: colX, y: rowY });
        colX += item.width + GRID_GAP_X;
        rowMaxH = Math.max(rowMaxH, item.height);
      }
      contentWidth = Math.max(contentWidth, colX - pad.left - GRID_GAP_X);
      rowY += rowMaxH + GRID_GAP_Y;
    }
    contentHeight = rowY - GRID_GAP_Y - pad.top;
  }

  const box: CachedContainerBox = {
    width: Math.max(245, pad.left + contentWidth + pad.right),
    height: Math.max(94, pad.top + contentHeight + pad.bottom),
    positions,
  };

  if (containerLayoutCache.size > 2000) {
    containerLayoutCache.clear();
  }
  containerLayoutCache.set(cacheKey, box);
  return box;
}

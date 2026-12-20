import type { Viewport } from './elkLayout.js';

/**
 * Central tunable parameters for Focal Mitosis, Surface Tension, Zoom Rebasing, and Agar.io Springs.
 */
export interface FocalPhysicsSettings {
  minZoom: number;
  maxZoom: number;
  wheelZoomSpeed: number;
  cursorHaloScreenPx: number;
  splitTensionStartPx: number;
  splitTriggerPx: number;
  splitTensionDamping: number;
  splitTargetScreenWidthPx: number;
  splitTargetMaxScreenHeightPx: number;
  splitMinPostZoom: number;
  /** Fraction of post-split landing zoom where zoom-out surface-tension begins (~1 scroll tick out) */
  absorbTensionStartRatio: number;
  /** Fraction of post-split landing zoom where container recombines (~2 scroll ticks of room before shrinking) */
  absorbTriggerRatio: number;
  /** Scale factor (< 1) applied to combine thresholds when no expanded module is hovered */
  unfocusedAbsorbScale: number;
  absorbTensionDamping: number;
  absorbTargetScreenWidthPx: number;
  absorbMaxPostZoom: number;
  tensionRelaxDelayMs: number;
  tensionRelaxSafetyFactor: number;
  postTransitionCooldownMs: number;
  nodeSpringStiffness: number;
  nodeSpringDamping: number;
  absorbNodeSpringDamping: number;
  cameraSpringStiffness: number;
  cameraSpringDamping: number;
}

export const DEFAULT_FOCAL_PHYSICS_CONFIG: FocalPhysicsSettings = {
  minZoom: 0.02,
  maxZoom: 2.6,
  wheelZoomSpeed: 0.0018,
  cursorHaloScreenPx: 72,

  splitTensionStartPx: 295,
  splitTriggerPx: 410,
  splitTensionDamping: 0.32,
  splitTargetScreenWidthPx: 680,
  splitTargetMaxScreenHeightPx: 560,
  splitMinPostZoom: 0.44,

  absorbTensionStartRatio: 0.8,
  absorbTriggerRatio: 0.62,
  unfocusedAbsorbScale: 0.78,
  absorbTensionDamping: 0.36,
  absorbTargetScreenWidthPx: 195,
  absorbMaxPostZoom: 1.05,

  tensionRelaxDelayMs: 280,
  tensionRelaxSafetyFactor: 0.96,
  postTransitionCooldownMs: 380,

  nodeSpringStiffness: 295,
  nodeSpringDamping: 21,
  absorbNodeSpringDamping: 25,
  cameraSpringStiffness: 310,
  cameraSpringDamping: 29,
};

// Mutable active physics settings reference for live Glass & Physics Lab tuning
export const FOCAL_PHYSICS_CONFIG: FocalPhysicsSettings = {
  ...DEFAULT_FOCAL_PHYSICS_CONFIG,
};

export interface PositionedBoxInput {
  id: string;
  parentId?: string;
  tier?: number;
  x?: number;
  y?: number;
  position?: { x: number; y: number };
  width?: number;
  height?: number;
  style?: { width?: number | string; height?: number | string };
}

export interface WorldRect {
  id: string;
  worldX: number;
  worldY: number;
  width: number;
  height: number;
  depth: number;
  tier?: number;
  parentId?: string;
}

export interface TensionState {
  nodeId: string;
  /** Full list of node IDs experiencing tension simultaneously (e.g. unfocused tier-wide recombine) */
  nodeIds?: ReadonlyArray<string>;
  mode: 'split' | 'absorb';
  progress: number;
  /** Exact zoom threshold where this tension band started (used for accurate rebound relaxation) */
  tensionStartZoom?: number;
}

export interface FocalTransitionAnchor {
  type: 'split' | 'absorb';
  containerId: string;
  /** Optional multi-container group IDs when recombining an entire tier simultaneously */
  containerIds?: ReadonlyArray<string>;
  /** Pre-collapse group bounding-box screen width (px) for smooth multi-module screen-span rebasing */
  preAbsorbScreenSpan?: number;
  relU: number;
  relV: number;
  screenX: number;
  screenY: number;
}

export type WheelZoomDecision =
  | {
      action: 'zoom';
      nextViewport: Viewport;
      tension: TensionState | null;
    }
  | {
      action: 'split' | 'absorb';
      targetNodeId: string;
      targetNodeIds?: string[];
      anchor: FocalTransitionAnchor;
      nextViewport: Viewport;
      tension: null;
    };

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function smoothstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

export function getBoxDimensions(node: PositionedBoxInput): { width: number; height: number } {
  const w =
    typeof node.width === 'number'
      ? node.width
      : typeof node.style?.width === 'number'
        ? node.style.width
        : 245;
  const h =
    typeof node.height === 'number'
      ? node.height
      : typeof node.style?.height === 'number'
        ? node.style.height
        : 94;
  return { width: w, height: h };
}

export function computeWorldRects(nodes: ReadonlyArray<PositionedBoxInput>): Map<string, WorldRect> {
  const byId = new Map<string, PositionedBoxInput>(nodes.map((n) => [n.id, n]));
  const out = new Map<string, WorldRect>();

  const resolveRect = (node: PositionedBoxInput): WorldRect => {
    const cached = out.get(node.id);
    if (cached) return cached;

    const { width, height } = getBoxDimensions(node);
    let worldX = node.x ?? node.position?.x ?? 0;
    let worldY = node.y ?? node.position?.y ?? 0;
    let depth = 0;

    if (node.parentId && byId.has(node.parentId)) {
      const parentRect = resolveRect(byId.get(node.parentId)!);
      worldX += parentRect.worldX;
      worldY += parentRect.worldY;
      depth = parentRect.depth + 1;
    }

    const rect: WorldRect = {
      id: node.id,
      worldX,
      worldY,
      width,
      height,
      depth,
      tier: node.tier,
      parentId: node.parentId,
    };
    out.set(node.id, rect);
    return rect;
  };

  for (const n of nodes) {
    resolveRect(n);
  }
  return out;
}

export function distancePointToRect(px: number, py: number, r: WorldRect): number {
  const dx = Math.max(r.worldX - px, 0, px - (r.worldX + r.width));
  const dy = Math.max(r.worldY - py, 0, py - (r.worldY + r.height));
  return Math.hypot(dx, dy);
}

export function findSplitTargetAtCursor(
  worldRects: Map<string, WorldRect>,
  childrenCountByNode: Map<string, number>,
  expandedIds: ReadonlySet<string>,
  cursorWorldX: number,
  cursorWorldY: number,
  zoom: number,
  cfg: FocalPhysicsSettings = FOCAL_PHYSICS_CONFIG,
): WorldRect | null {
  const maxWorldDist = cfg.cursorHaloScreenPx / Math.max(zoom, 0.05);
  let bestDirect: WorldRect | null = null;
  let bestHalo: { rect: WorldRect; dist: number } | null = null;

  for (const rect of worldRects.values()) {
    if (expandedIds.has(rect.id)) continue;
    if ((childrenCountByNode.get(rect.id) ?? 0) === 0) continue;

    const dist = distancePointToRect(cursorWorldX, cursorWorldY, rect);
    if (dist === 0) {
      if (!bestDirect || rect.depth > bestDirect.depth) {
        bestDirect = rect;
      }
    } else if (dist <= maxWorldDist) {
      if (!bestHalo || dist < bestHalo.dist) {
        bestHalo = { rect, dist };
      }
    }
  }

  return bestDirect ?? bestHalo?.rect ?? null;
}

export interface ResolvedAbsorbTargets {
  /** True when the cursor is directly inside a collapsible expanded container; false for unfocused tier-wide recombine */
  focused: boolean;
  targets: WorldRect[];
}

export function resolveAbsorbTargets(
  worldRects: Map<string, WorldRect>,
  expandedIds: ReadonlySet<string>,
  cursorWorldX: number,
  cursorWorldY: number,
): ResolvedAbsorbTargets | null {
  // Depth-first: outer containers that still have expanded descendants wait until those inner containers recombine
  const ancestorsOfExpanded = new Set<string>();
  for (const r of worldRects.values()) {
    if (!expandedIds.has(r.id) || !r.parentId) continue;
    let pid: string | undefined = r.parentId;
    const seen = new Set<string>();
    while (pid && !seen.has(pid)) {
      seen.add(pid);
      ancestorsOfExpanded.add(pid);
      pid = worldRects.get(pid)?.parentId;
    }
  }

  const leafExpanded: WorldRect[] = [];
  let bestContaining: WorldRect | null = null;

  for (const rect of worldRects.values()) {
    if (!expandedIds.has(rect.id) || ancestorsOfExpanded.has(rect.id)) continue;
    leafExpanded.push(rect);

    if (distancePointToRect(cursorWorldX, cursorWorldY, rect) === 0) {
      if (!bestContaining || rect.depth > bestContaining.depth) {
        bestContaining = rect;
      }
    }
  }

  if (bestContaining) {
    return { focused: true, targets: [bestContaining] };
  }

  if (leafExpanded.length === 0) {
    return null;
  }

  // No collapsible module is hovered: select ALL expanded containers of the deepest active tier
  const logicalTierOf = (r: WorldRect): number => Math.max(1, r.tier ?? r.depth + 1);
  let maxTier = -Infinity;
  for (const r of leafExpanded) {
    const t = logicalTierOf(r);
    if (t > maxTier) maxTier = t;
  }
  let maxDepth = -Infinity;
  for (const r of leafExpanded) {
    if (logicalTierOf(r) === maxTier && r.depth > maxDepth) {
      maxDepth = r.depth;
    }
  }

  const tierTargets = leafExpanded.filter(
    (r) => logicalTierOf(r) === maxTier && r.depth === maxDepth,
  );
  return tierTargets.length > 0 ? { focused: false, targets: tierTargets } : null;
}

export function findAbsorbTargetAtCursor(
  worldRects: Map<string, WorldRect>,
  expandedIds: ReadonlySet<string>,
  cursorWorldX: number,
  cursorWorldY: number,
  viewportCenterWorldX: number,
  viewportCenterWorldY: number,
): WorldRect | null {
  const resolved = resolveAbsorbTargets(worldRects, expandedIds, cursorWorldX, cursorWorldY);
  if (!resolved) return null;
  if (resolved.focused || resolved.targets.length === 1) {
    return resolved.targets[0]!;
  }

  let best: { rect: WorldRect; score: number } | null = null;
  for (const rect of resolved.targets) {
    const distCursor = distancePointToRect(cursorWorldX, cursorWorldY, rect);
    const distCenter = distancePointToRect(viewportCenterWorldX, viewportCenterWorldY, rect);
    const score = Math.min(distCursor, distCenter) - rect.depth * 2500;
    if (!best || score < best.score) {
      best = { rect, score };
    }
  }
  return best?.rect ?? resolved.targets[0]!;
}

export function computePostSplitRestZoom(
  containerWidth: number,
  containerHeight: number,
  cfg: FocalPhysicsSettings = FOCAL_PHYSICS_CONFIG,
): number {
  const idealByW = cfg.splitTargetScreenWidthPx / Math.max(containerWidth, 240);
  const idealByH = cfg.splitTargetMaxScreenHeightPx / Math.max(containerHeight, 180);
  const ideal = Math.min(idealByW, idealByH);
  return clamp(ideal, cfg.splitMinPostZoom, cfg.maxZoom);
}

export function computeContainerAbsorbZoomThresholds(
  containerWidth: number,
  containerHeight: number,
  cfg: FocalPhysicsSettings = FOCAL_PHYSICS_CONFIG,
): {
  postSplitZoom: number;
  tensionStartZoom: number;
  triggerZoom: number;
} {
  const postSplitZoom = computePostSplitRestZoom(containerWidth, containerHeight, cfg);
  const tensionStartZoom = Math.max(
    cfg.minZoom * 1.12,
    postSplitZoom * cfg.absorbTensionStartRatio,
  );
  const triggerZoom = Math.max(
    cfg.minZoom * 1.02,
    postSplitZoom * cfg.absorbTriggerRatio,
  );
  return { postSplitZoom, tensionStartZoom, triggerZoom };
}

export function zoomAroundScreenPoint(
  viewport: Viewport,
  screenX: number,
  screenY: number,
  nextZoom: number,
): Viewport {
  const worldX = (screenX - viewport.x) / viewport.zoom;
  const worldY = (screenY - viewport.y) / viewport.zoom;
  return {
    x: screenX - worldX * nextZoom,
    y: screenY - worldY * nextZoom,
    zoom: nextZoom,
  };
}

export function evaluateWheelZoomStep(params: {
  viewport: Viewport;
  canvasWidth: number;
  canvasHeight: number;
  cursorScreenX: number;
  cursorScreenY: number;
  rawDeltaY: number;
  isTrackpadPinch: boolean;
  worldRects: Map<string, WorldRect>;
  childrenCountByNode: Map<string, number>;
  expandedIds: ReadonlySet<string>;
  cfg?: FocalPhysicsSettings;
}): WheelZoomDecision {
  const cfg = params.cfg ?? FOCAL_PHYSICS_CONFIG;
  const {
    viewport,
    canvasWidth,
    canvasHeight,
    cursorScreenX,
    cursorScreenY,
    rawDeltaY,
    isTrackpadPinch,
    worldRects,
    childrenCountByNode,
    expandedIds,
  } = params;

  const scaledDelta = clamp(rawDeltaY * (isTrackpadPinch ? 4.2 : 1.0), -135, 135);
  if (Math.abs(scaledDelta) < 0.05) {
    return { action: 'zoom', nextViewport: viewport, tension: null };
  }

  const cursorWorldX = (cursorScreenX - viewport.x) / viewport.zoom;
  const cursorWorldY = (cursorScreenY - viewport.y) / viewport.zoom;
  const zoomingIn = scaledDelta < 0;

  if (zoomingIn) {
    const target = findSplitTargetAtCursor(
      worldRects,
      childrenCountByNode,
      expandedIds,
      cursorWorldX,
      cursorWorldY,
      viewport.zoom,
      cfg,
    );

    if (target) {
      const currScreenW = target.width * viewport.zoom;
      const preProgress = clamp(
        (currScreenW - cfg.splitTensionStartPx) /
          Math.max(10, cfg.splitTriggerPx - cfg.splitTensionStartPx),
        0,
        1,
      );
      const gain =
        currScreenW >= cfg.splitTensionStartPx
          ? 1 - (1 - cfg.splitTensionDamping) * smoothstep(preProgress)
          : 1;

      const nextZoom = clamp(
        viewport.zoom * Math.exp(-scaledDelta * cfg.wheelZoomSpeed * gain),
        cfg.minZoom,
        cfg.maxZoom,
      );
      const nextViewport = zoomAroundScreenPoint(viewport, cursorScreenX, cursorScreenY, nextZoom);
      const nextScreenW = target.width * nextZoom;

      if (nextScreenW >= cfg.splitTriggerPx) {
        const relU = clamp((cursorWorldX - target.worldX) / target.width, 0.2, 0.8);
        const relV = clamp((cursorWorldY - target.worldY) / target.height, 0.2, 0.8);
        return {
          action: 'split',
          targetNodeId: target.id,
          anchor: {
            type: 'split',
            containerId: target.id,
            relU,
            relV,
            screenX: cursorScreenX,
            screenY: cursorScreenY,
          },
          nextViewport,
          tension: null,
        };
      }

      if (nextScreenW > cfg.splitTensionStartPx) {
        const progress = clamp(
          (nextScreenW - cfg.splitTensionStartPx) /
            Math.max(10, cfg.splitTriggerPx - cfg.splitTensionStartPx),
          0,
          0.999,
        );
        return {
          action: 'zoom',
          nextViewport,
          tension: { nodeId: target.id, mode: 'split', progress },
        };
      }

      return { action: 'zoom', nextViewport, tension: null };
    }
  } else {
    const resolved = resolveAbsorbTargets(
      worldRects,
      expandedIds,
      cursorWorldX,
      cursorWorldY,
    );

    if (resolved && resolved.targets.length > 0) {
      const { focused, targets } = resolved;
      const thresholdScale = focused ? 1.0 : cfg.unfocusedAbsorbScale;

      let tensionStartZoom = Infinity;
      let triggerZoom = Infinity;
      for (const tRect of targets) {
        const base = computeContainerAbsorbZoomThresholds(tRect.width, tRect.height, cfg);
        const tTrigger = Math.max(cfg.minZoom * 1.02, base.triggerZoom * thresholdScale);
        const tStart = Math.max(tTrigger + 0.015, base.tensionStartZoom * thresholdScale);
        if (tTrigger < triggerZoom) {
          triggerZoom = tTrigger;
        }
        if (tStart < tensionStartZoom) {
          tensionStartZoom = tStart;
        }
      }
      tensionStartZoom = Math.max(tensionStartZoom, triggerZoom + 0.015);

      const bandSpan = Math.max(0.01, tensionStartZoom - triggerZoom);
      const preProgress = clamp((tensionStartZoom - viewport.zoom) / bandSpan, 0, 1);
      const gain =
        viewport.zoom <= tensionStartZoom
          ? 1 - (1 - cfg.absorbTensionDamping) * smoothstep(preProgress)
          : 1;

      const nextZoom = clamp(
        viewport.zoom * Math.exp(-scaledDelta * cfg.wheelZoomSpeed * gain),
        cfg.minZoom,
        cfg.maxZoom,
      );
      const nextViewport = zoomAroundScreenPoint(viewport, cursorScreenX, cursorScreenY, nextZoom);
      const targetIds = targets.map((r) => r.id);

      if (nextZoom <= triggerZoom) {
        if (focused) {
          const target = targets[0]!;
          const relU = clamp((cursorWorldX - target.worldX) / target.width, 0.2, 0.8);
          const relV = clamp((cursorWorldY - target.worldY) / target.height, 0.2, 0.8);
          return {
            action: 'absorb',
            targetNodeId: target.id,
            targetNodeIds: [target.id],
            anchor: {
              type: 'absorb',
              containerId: target.id,
              containerIds: [target.id],
              relU,
              relV,
              screenX: cursorScreenX,
              screenY: cursorScreenY,
            },
            nextViewport,
            tension: null,
          };
        }

        // Unfocused tier-wide recombine: compute group bounding box across all collapsing modules of this tier
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const r of targets) {
          if (r.worldX < minX) minX = r.worldX;
          if (r.worldY < minY) minY = r.worldY;
          if (r.worldX + r.width > maxX) maxX = r.worldX + r.width;
          if (r.worldY + r.height > maxY) maxY = r.worldY + r.height;
        }
        const groupWidth = Math.max(1, maxX - minX);
        const groupCenterX = (minX + maxX) * 0.5;
        const groupCenterY = (minY + maxY) * 0.5;

        const anchorScreenX = clamp(
          groupCenterX * viewport.zoom + viewport.x,
          canvasWidth * 0.15,
          canvasWidth * 0.85,
        );
        const anchorScreenY = clamp(
          groupCenterY * viewport.zoom + viewport.y,
          canvasHeight * 0.15,
          canvasHeight * 0.85,
        );

        return {
          action: 'absorb',
          targetNodeId: targets[0]!.id,
          targetNodeIds: targetIds,
          anchor: {
            type: 'absorb',
            containerId: targets[0]!.id,
            containerIds: targetIds,
            preAbsorbScreenSpan: Math.max(40, groupWidth * viewport.zoom),
            relU: 0.5,
            relV: 0.5,
            screenX: anchorScreenX,
            screenY: anchorScreenY,
          },
          nextViewport,
          tension: null,
        };
      }

      if (nextZoom < tensionStartZoom) {
        const progress = clamp((tensionStartZoom - nextZoom) / bandSpan, 0, 0.999);
        return {
          action: 'zoom',
          nextViewport,
          tension: {
            nodeId: targets[0]!.id,
            nodeIds: targetIds,
            mode: 'absorb',
            progress,
            tensionStartZoom,
          },
        };
      }

      return { action: 'zoom', nextViewport, tension: null };
    }
  }

  const nextZoom = clamp(
    viewport.zoom * Math.exp(-scaledDelta * cfg.wheelZoomSpeed),
    cfg.minZoom,
    cfg.maxZoom,
  );
  return {
    action: 'zoom',
    nextViewport: zoomAroundScreenPoint(viewport, cursorScreenX, cursorScreenY, nextZoom),
    tension: null,
  };
}

export function computeRebasedTargetZoom(
  anchor: FocalTransitionAnchor,
  newContainerWidth: number,
  newContainerHeight: number,
  currentZoom: number,
  cfg: FocalPhysicsSettings = FOCAL_PHYSICS_CONFIG,
): number {
  if (anchor.type === 'split') {
    const idealByW = cfg.splitTargetScreenWidthPx / Math.max(newContainerWidth, 240);
    const idealByH = cfg.splitTargetMaxScreenHeightPx / Math.max(newContainerHeight, 180);
    const ideal = Math.min(idealByW, idealByH);
    return clamp(ideal, cfg.splitMinPostZoom, Math.max(cfg.splitMinPostZoom, currentZoom * 0.88));
  }
  const ideal = cfg.absorbTargetScreenWidthPx / Math.max(newContainerWidth, 180);
  return clamp(ideal, Math.min(currentZoom * 1.15, cfg.absorbMaxPostZoom), cfg.absorbMaxPostZoom);
}

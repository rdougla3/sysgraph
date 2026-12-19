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
  parentId?: string;
}

export interface TensionState {
  nodeId: string;
  mode: 'split' | 'absorb';
  progress: number;
}

export interface FocalTransitionAnchor {
  type: 'split' | 'absorb';
  containerId: string;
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

export function findAbsorbTargetAtCursor(
  worldRects: Map<string, WorldRect>,
  expandedIds: ReadonlySet<string>,
  cursorWorldX: number,
  cursorWorldY: number,
  viewportCenterWorldX: number,
  viewportCenterWorldY: number,
): WorldRect | null {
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

  let bestContaining: WorldRect | null = null;
  let bestFallback: { rect: WorldRect; score: number } | null = null;

  for (const rect of worldRects.values()) {
    if (!expandedIds.has(rect.id) || ancestorsOfExpanded.has(rect.id)) continue;

    const distCursor = distancePointToRect(cursorWorldX, cursorWorldY, rect);
    if (distCursor === 0) {
      if (!bestContaining || rect.depth > bestContaining.depth) {
        bestContaining = rect;
      }
    } else {
      const distCenter = distancePointToRect(viewportCenterWorldX, viewportCenterWorldY, rect);
      const score = Math.min(distCursor, distCenter) - rect.depth * 2500;
      if (!bestFallback || score < bestFallback.score) {
        bestFallback = { rect, score };
      }
    }
  }

  return bestContaining ?? bestFallback?.rect ?? null;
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
    const vpCenterWorldX = (canvasWidth * 0.5 - viewport.x) / viewport.zoom;
    const vpCenterWorldY = (canvasHeight * 0.5 - viewport.y) / viewport.zoom;
    const target = findAbsorbTargetAtCursor(
      worldRects,
      expandedIds,
      cursorWorldX,
      cursorWorldY,
      vpCenterWorldX,
      vpCenterWorldY,
    );

    if (target) {
      const { tensionStartZoom, triggerZoom } = computeContainerAbsorbZoomThresholds(
        target.width,
        target.height,
        cfg,
      );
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

      if (nextZoom <= triggerZoom) {
        const cursorInside = distancePointToRect(cursorWorldX, cursorWorldY, target) === 0;
        const anchorScreenX = cursorInside
          ? cursorScreenX
          : clamp(
              (target.worldX + target.width * 0.5) * viewport.zoom + viewport.x,
              canvasWidth * 0.15,
              canvasWidth * 0.85,
            );
        const anchorScreenY = cursorInside
          ? cursorScreenY
          : clamp(
              (target.worldY + target.height * 0.5) * viewport.zoom + viewport.y,
              canvasHeight * 0.15,
              canvasHeight * 0.85,
            );
        const relU = cursorInside
          ? clamp((cursorWorldX - target.worldX) / target.width, 0.2, 0.8)
          : 0.5;
        const relV = cursorInside
          ? clamp((cursorWorldY - target.worldY) / target.height, 0.2, 0.8)
          : 0.5;

        return {
          action: 'absorb',
          targetNodeId: target.id,
          anchor: {
            type: 'absorb',
            containerId: target.id,
            relU,
            relV,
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
          tension: { nodeId: target.id, mode: 'absorb', progress },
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

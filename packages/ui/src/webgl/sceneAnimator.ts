import type { ActiveHighlight } from '@sysgraph/schema';
import type { SceneEdgeLayout, SceneLayoutResult, SceneNodeLayout, Viewport } from '../layout/elkLayout.js';
import {
  FOCAL_PHYSICS_CONFIG,
  clamp,
  computeRebasedTargetZoom,
  computeWorldRects,
  type FocalTransitionAnchor,
  type TensionState,
  type WorldRect,
} from '../layout/focalPhysics.js';
import { SpatialHitIndex, type IndexedNodeBox } from './spatialIndex.js';

interface ScalarSpring {
  value: number;
  velocity: number;
  target: number;
}

export interface AnimatedNodeRenderState {
  layout: SceneNodeLayout;
  /** Live animated local offset relative to parentId */
  localX: number;
  localY: number;
  /** Live resolved world coordinates */
  worldX: number;
  worldY: number;
  width: number;
  height: number;
  opacity: number;
  scale: number;
  /** Smoothly interpolated 0..1 hover state */
  hoverMix: number;
  /** Smoothly interpolated 0..1 selection state */
  selectMix: number;
  /** Active surface-tension progress (0 when inactive) */
  tensionMode: 'none' | 'split' | 'absorb';
  tensionProgress: number;
  /** Node's intrinsic glass tier: 0=baseline, 1=resting expanded, 2=selected, 2.1=hovered, 2.5=tension */
  ownZ: number;
  /** Effective Z plane accounting for elevated parent glass containers */
  effectiveZ: number;
  isHighlighted: boolean;
  isDimmed: boolean;
  highlightStepNumber?: number;
  isAbsorbingGhost: boolean;
}

export interface AnimatedSceneSnapshot {
  nodes: AnimatedNodeRenderState[];
  nodeById: Map<string, AnimatedNodeRenderState>;
  edges: SceneEdgeLayout[];
  /** Edge IDs rendered in Pass 4 on top of active elevated Liquid Glass */
  foregroundEdgeIds: Set<string>;
  /** Edge IDs visually highlighted in accent color (hovered leaf/child node, selected node/container, or MCP highlight) */
  emphasizedEdgeIds: Set<string>;
  highlight: ActiveHighlight | null;
}

interface InternalAnimNode {
  layout: SceneNodeLayout;
  x: ScalarSpring;
  y: ScalarSpring;
  w: ScalarSpring;
  h: ScalarSpring;
  opacity: ScalarSpring;
  scale: ScalarSpring;
  hoverMix: number;
  selectMix: number;
  isAbsorbingGhost: boolean;
}

function stepScalarSpring(
  s: ScalarSpring,
  stiffness: number,
  damping: number,
  dt: number,
): boolean {
  const displacement = s.value - s.target;
  const accel = -stiffness * displacement - damping * s.velocity;
  s.velocity += accel * dt;
  s.value += s.velocity * dt;

  if (Math.abs(s.value - s.target) < 0.3 && Math.abs(s.velocity) < 1.2) {
    s.value = s.target;
    s.velocity = 0;
    return false;
  }
  return true;
}

export class WebGlSceneAnimator {
  readonly hitIndex = new SpatialHitIndex();

  private nodes = new Map<string, InternalAnimNode>();
  private edges: SceneEdgeLayout[] = [];
  private viewport: Viewport = { x: 0, y: 0, zoom: 0.65 };
  private hoveredNodeId: string | null = null;
  private selectedNodeId: string | null = null;
  private tension: TensionState | null = null;
  private highlight: ActiveHighlight | null = null;

  private activeAnchor: {
    anchor: FocalTransitionAnchor;
    screenSpan: ScalarSpring;
  } | null = null;
  private activeFitCamera: {
    targetIds: string[];
    screenCenterX: number;
    screenCenterY: number;
    screenSpan: ScalarSpring;
  } | null = null;

  private rafId: number | null = null;
  private lastTimestamp = 0;
  private idleSnapshotCache: AnimatedSceneSnapshot | null = null;
  private activeTransitionMode: 'split' | 'absorb' | 'other' = 'other';

  constructor(
    private readonly onFrame: (snapshot: AnimatedSceneSnapshot, viewport: Viewport) => void,
  ) {}

  getViewport(): Viewport {
    return this.viewport;
  }

  setViewportImmediate(vp: Viewport): void {
    this.viewport = vp;
    this.requestRender();
  }

  cancelCameraLock(): void {
    this.activeAnchor = null;
    this.activeFitCamera = null;
  }

  setHoveredNode(nodeId: string | null): void {
    if (this.hoveredNodeId === nodeId) return;
    this.hoveredNodeId = nodeId;
    this.idleSnapshotCache = null;
    this.ensureLoop();
  }

  setSelectedNode(nodeId: string | null): void {
    if (this.selectedNodeId === nodeId) return;
    this.selectedNodeId = nodeId;
    this.idleSnapshotCache = null;
    this.ensureLoop();
  }

  setTension(tension: TensionState | null): void {
    this.tension = tension;
    this.idleSnapshotCache = null;
    this.requestRender();
  }

  setHighlight(highlight: ActiveHighlight | null): void {
    this.highlight = highlight;
    this.idleSnapshotCache = null;
    this.requestRender();
    if (this.hasAnimatedEdges()) {
      this.ensureLoop();
    }
  }

  getWorldRectsMap(): Map<string, WorldRect> {
    const out = new Map<string, WorldRect>();
    for (const box of this.hitIndex.getAllBoxes()) {
      out.set(box.id, {
        id: box.id,
        worldX: box.worldX,
        worldY: box.worldY,
        width: box.width,
        height: box.height,
        depth: box.depth,
        tier: box.tier,
        parentId: box.parentId,
      });
    }
    return out;
  }

  dragTopLevelNode(nodeId: string, worldX: number, worldY: number): void {
    const st = this.nodes.get(nodeId);
    if (!st || st.layout.parentId) return;
    st.x.value = worldX;
    st.x.target = worldX;
    st.x.velocity = 0;
    st.y.value = worldY;
    st.y.target = worldY;
    st.y.velocity = 0;
    this.idleSnapshotCache = null;
    this.requestRender();
  }

  hasAnimatedEdges(): boolean {
    if (
      this.highlight &&
      (this.highlight.edgeIds.length > 0 || this.highlight.nodeIds.length > 1)
    ) {
      return true;
    }
    return this.edges.some((e) => e.diffStatus === 'added');
  }

  transitionToLayout(params: {
    layout: SceneLayoutResult;
    anchor?: FocalTransitionAnchor | null;
    fitTarget?: 'ALL' | string | null;
    canvasSize?: { width: number; height: number } | null;
  }): void {
    const { layout, anchor, fitTarget, canvasSize } = params;
    this.edges = layout.edges;
    this.idleSnapshotCache = null;
    const nextNodes = layout.nodes;

    if (this.nodes.size === 0) {
      for (const n of nextNodes) {
        this.nodes.set(n.id, {
          layout: n,
          x: { value: n.x, velocity: 0, target: n.x },
          y: { value: n.y, velocity: 0, target: n.y },
          w: { value: n.width, velocity: 0, target: n.width },
          h: { value: n.height, velocity: 0, target: n.height },
          opacity: { value: 1, velocity: 0, target: 1 },
          scale: { value: 1, velocity: 0, target: 1 },
          hoverMix: 0,
          selectMix: this.selectedNodeId === n.id ? 1 : 0,
          isAbsorbingGhost: false,
        });
      }
      if (fitTarget && canvasSize && canvasSize.width > 0 && canvasSize.height > 0) {
        const info = computeTargetFitInfo(nextNodes, fitTarget, canvasSize);
        if (info) {
          this.viewport = {
            x: canvasSize.width * 0.5 - info.centerX * info.targetZoom,
            y: canvasSize.height * 0.5 - info.centerY * info.targetZoom,
            zoom: info.targetZoom,
          };
        }
      }
      this.requestRender();
      if (this.hasAnimatedEdges()) {
        this.ensureLoop();
      }
      return;
    }

    const nextMap = new Map<string, SceneNodeLayout>(nextNodes.map((n) => [n.id, n]));
    const splitOld = anchor?.type === 'split' ? this.nodes.get(anchor.containerId) : undefined;
    const absorbingParentIds =
      anchor?.type === 'absorb'
        ? new Set(anchor.containerIds ?? [anchor.containerId])
        : null;
    let prevLiveCount = 0;
    for (const prev of this.nodes.values()) {
      if (!prev.isAbsorbingGhost) prevLiveCount++;
    }
    this.activeTransitionMode =
      anchor?.type === 'absorb' || (!anchor && nextNodes.length < prevLiveCount)
        ? 'absorb'
        : anchor?.type === 'split'
          ? 'split'
          : 'other';

    const updated = new Map<string, InternalAnimNode>();

    for (const n of nextNodes) {
      const prev = this.nodes.get(n.id);
      if (prev && !prev.isAbsorbingGhost && prev.layout.parentId === n.parentId) {
        prev.layout = n;
        prev.x.target = n.x;
        prev.y.target = n.y;
        prev.w.target = n.width;
        prev.h.target = n.height;
        prev.opacity.target = 1;
        prev.scale.target = 1;
        if (anchor?.type === 'split' && n.id === anchor.containerId) {
          prev.w.velocity += 380;
          prev.h.velocity += 250;
        }
        updated.set(n.id, prev);
      } else if (prev) {
        updated.set(n.id, {
          layout: n,
          x: { value: prev.x.value, velocity: 0, target: n.x },
          y: { value: prev.y.value, velocity: 0, target: n.y },
          w: { value: prev.w.value, velocity: 0, target: n.width },
          h: { value: prev.h.value, velocity: 0, target: n.height },
          opacity: { value: 1, velocity: 0, target: 1 },
          scale: { value: 1, velocity: 0, target: 1 },
          hoverMix: prev.hoverMix,
          selectMix: prev.selectMix,
          isAbsorbingGhost: false,
        });
      } else {
        // Newly spawned node (radial burst out of parent center on Focal Mitosis!)
        let startX = n.x;
        let startY = n.y;
        let startScale = 0.75;
        let vx = 0;
        let vy = 0;

        if (n.parentId && splitOld && anchor?.type === 'split' && n.parentId === anchor.containerId) {
          startX = Math.max(12, (splitOld.w.value - n.width) * 0.5);
          startY = Math.max(24, (splitOld.h.value - n.height) * 0.5);
          startScale = 0.48;
          vx = (n.x - startX) * 2.1;
          vy = (n.y - startY) * 2.1;
        } else if (n.parentId && this.nodes.has(n.parentId)) {
          const p = this.nodes.get(n.parentId)!;
          startX = Math.max(12, (p.w.value - n.width) * 0.5);
          startY = Math.max(24, (p.h.value - n.height) * 0.5);
          startScale = 0.58;
        }

        updated.set(n.id, {
          layout: n,
          x: { value: startX, velocity: vx, target: n.x },
          y: { value: startY, velocity: vy, target: n.y },
          w: { value: n.width, velocity: 0, target: n.width },
          h: { value: n.height, velocity: 0, target: n.height },
          opacity: { value: 0.15, velocity: 0, target: 1 },
          scale: { value: startScale, velocity: 1.6, target: 1 },
          hoverMix: 0,
          selectMix: this.selectedNodeId === n.id ? 1 : 0,
          isAbsorbingGhost: false,
        });
      }
    }

    // Keep absorbing child cells alive briefly so they shrink inward into their collapsing parent center(s)
    if (absorbingParentIds) {
      for (const [id, prev] of this.nodes.entries()) {
        if (nextMap.has(id)) continue;
        const pid = prev.layout.parentId;
        if (pid && absorbingParentIds.has(pid) && nextMap.has(pid)) {
          const absorbNew = nextMap.get(pid)!;
          const pullX = (absorbNew.width - prev.w.value) * 0.5;
          const pullY = (absorbNew.height - prev.h.value) * 0.5;
          updated.set(id, {
            ...prev,
            x: { value: prev.x.value, velocity: 0, target: pullX },
            y: { value: prev.y.value, velocity: 0, target: pullY },
            w: { value: prev.w.value, velocity: 0, target: prev.w.value * 0.55 },
            h: { value: prev.h.value, velocity: 0, target: prev.h.value * 0.55 },
            opacity: { value: 0.85, velocity: 0, target: 0 },
            scale: { value: 1, velocity: 0, target: 0.35 },
            isAbsorbingGhost: true,
          });
        }
      }
    }

    this.nodes = updated;

    // Configure screen-span invariant camera spring z(t) = S(t) / W(t)
    if (fitTarget && canvasSize && canvasSize.width > 0 && canvasSize.height > 0) {
      const info = computeTargetFitInfo(nextNodes, fitTarget, canvasSize);
      this.activeAnchor = null;
      if (info) {
        const liveBox = this.computeLiveBoundingBox(info.targetIds);
        const startSpan = (liveBox?.width ?? info.boxWidth) * this.viewport.zoom;
        const targetSpan = info.boxWidth * info.targetZoom;
        this.activeFitCamera = {
          targetIds: info.targetIds,
          screenCenterX: canvasSize.width * 0.5,
          screenCenterY: canvasSize.height * 0.5,
          screenSpan: {
            value: Math.max(40, startSpan),
            velocity: 0,
            target: Math.max(40, targetSpan),
          },
        };
      } else {
        this.activeFitCamera = null;
      }
    } else if (
      anchor &&
      anchor.type === 'absorb' &&
      anchor.containerIds &&
      anchor.containerIds.length > 1
    ) {
      const nextRects = computeWorldRects(nextNodes);
      let minX = Infinity;
      let maxX = -Infinity;
      for (const id of anchor.containerIds) {
        const r = nextRects.get(id);
        if (!r) continue;
        if (r.worldX < minX) minX = r.worldX;
        if (r.worldX + r.width > maxX) maxX = r.worldX + r.width;
      }
      if (Number.isFinite(minX)) {
        const newGroupWidth = Math.max(1, maxX - minX);
        const liveGroupBox = this.computeLiveBoundingBox(anchor.containerIds);
        const startSpan =
          anchor.preAbsorbScreenSpan ??
          (liveGroupBox?.width ?? newGroupWidth) * this.viewport.zoom;
        const targetZoom = clamp(
          (startSpan * 0.92) / Math.max(newGroupWidth, 240),
          FOCAL_PHYSICS_CONFIG.minZoom,
          FOCAL_PHYSICS_CONFIG.absorbMaxPostZoom,
        );
        const targetSpan = newGroupWidth * targetZoom;
        this.activeFitCamera = null;
        this.activeAnchor = {
          anchor,
          screenSpan: {
            value: Math.max(40, startSpan),
            velocity: -220,
            target: Math.max(40, targetSpan),
          },
        };
      } else {
        this.activeAnchor = null;
        this.activeFitCamera = null;
      }
    } else if (anchor && nextMap.has(anchor.containerId)) {
      const targetNode = nextMap.get(anchor.containerId)!;
      const targetZoom = computeRebasedTargetZoom(
        anchor,
        targetNode.width,
        targetNode.height,
        this.viewport.zoom,
      );
      const liveRect = this.computeLiveWorldRect(anchor.containerId);
      const startSpan = (liveRect?.width ?? targetNode.width) * this.viewport.zoom;
      const targetSpan = targetNode.width * targetZoom;
      this.activeFitCamera = null;
      this.activeAnchor = {
        anchor,
        screenSpan: {
          value: Math.max(40, startSpan),
          velocity: anchor.type === 'split' ? 360 : -220,
          target: Math.max(40, targetSpan),
        },
      };
    } else {
      this.activeAnchor = null;
      this.activeFitCamera = null;
    }

    this.ensureLoop();
  }

  requestRender(): void {
    const snap = this.buildSnapshot();
    this.onFrame(snap, this.viewport);
  }

  dispose(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.nodes.clear();
  }

  private ensureLoop(): void {
    if (this.rafId !== null) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.stepFrame(0.05);
      return;
    }
    this.lastTimestamp = performance.now();
    const tick = (now: number) => {
      const rawDt = (now - this.lastTimestamp) / 1000;
      this.lastTimestamp = now;
      const dt = clamp(rawDt || 0.016, 0.004, 0.033);

      const stillMoving = this.stepFrame(dt);
      if (stillMoving || this.hasAnimatedEdges()) {
        this.rafId = requestAnimationFrame(tick);
      } else {
        this.rafId = null;
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stepFrame(dt: number): boolean {
    const cfg = FOCAL_PHYSICS_CONFIG;
    const activeDamping =
      this.activeTransitionMode === 'absorb'
        ? cfg.absorbNodeSpringDamping
        : cfg.nodeSpringDamping;
    let anyMoving = false;
    let anyMutated = false;
    const smoothRate = 1 - Math.exp(-20 * dt);

    for (const [id, st] of Array.from(this.nodes.entries())) {
      const prevX = st.x.value;
      const prevY = st.y.value;
      const prevW = st.w.value;
      const prevH = st.h.value;
      const prevO = st.opacity.value;
      const prevS = st.scale.value;

      const mx = stepScalarSpring(st.x, cfg.nodeSpringStiffness, activeDamping, dt);
      const my = stepScalarSpring(st.y, cfg.nodeSpringStiffness, activeDamping, dt);
      const mw = stepScalarSpring(st.w, cfg.nodeSpringStiffness, activeDamping, dt);
      const mh = stepScalarSpring(st.h, cfg.nodeSpringStiffness, activeDamping, dt);
      const mo = stepScalarSpring(st.opacity, 340, 32, dt);
      const ms = stepScalarSpring(st.scale, cfg.nodeSpringStiffness, activeDamping, dt);

      if (
        st.x.value !== prevX ||
        st.y.value !== prevY ||
        st.w.value !== prevW ||
        st.h.value !== prevH ||
        st.opacity.value !== prevO ||
        st.scale.value !== prevS
      ) {
        anyMutated = true;
      }

      const targetHover = !st.isAbsorbingGhost && this.hoveredNodeId === id ? 1 : 0;
      const targetSelect = !st.isAbsorbingGhost && this.selectedNodeId === id ? 1 : 0;
      if (Math.abs(st.hoverMix - targetHover) > 0.005) {
        st.hoverMix += (targetHover - st.hoverMix) * smoothRate;
        anyMoving = true;
        anyMutated = true;
      } else if (st.hoverMix !== targetHover) {
        st.hoverMix = targetHover;
        anyMutated = true;
      }
      if (Math.abs(st.selectMix - targetSelect) > 0.005) {
        st.selectMix += (targetSelect - st.selectMix) * smoothRate;
        anyMoving = true;
        anyMutated = true;
      } else if (st.selectMix !== targetSelect) {
        st.selectMix = targetSelect;
        anyMutated = true;
      }

      const nodeMoving = mx || my || mw || mh || mo || ms;
      if (st.isAbsorbingGhost && (!nodeMoving || st.opacity.value <= 0.04)) {
        this.nodes.delete(id);
        anyMutated = true;
      } else if (nodeMoving) {
        anyMoving = true;
      }
    }

    if (this.activeFitCamera) {
      const spanMoving = stepScalarSpring(this.activeFitCamera.screenSpan, 300, 35, dt);
      if (spanMoving) anyMoving = true;

      const liveBox = this.computeLiveBoundingBox(this.activeFitCamera.targetIds);
      if (liveBox && liveBox.width > 1) {
        const z = clamp(
          this.activeFitCamera.screenSpan.value / liveBox.width,
          cfg.minZoom,
          cfg.maxZoom,
        );
        this.viewport = {
          x: this.activeFitCamera.screenCenterX - liveBox.centerX * z,
          y: this.activeFitCamera.screenCenterY - liveBox.centerY * z,
          zoom: z,
        };
      }
      if (!anyMoving) this.activeFitCamera = null;
    } else if (this.activeAnchor) {
      const spanMoving = stepScalarSpring(
        this.activeAnchor.screenSpan,
        cfg.nodeSpringStiffness,
        activeDamping,
        dt,
      );
      if (spanMoving) anyMoving = true;

      const { anchor, screenSpan } = this.activeAnchor;
      if (anchor.containerIds && anchor.containerIds.length > 1) {
        const liveBox = this.computeLiveBoundingBox(anchor.containerIds);
        if (liveBox && liveBox.width > 1) {
          const z = clamp(screenSpan.value / liveBox.width, cfg.minZoom, cfg.maxZoom);
          const minX = liveBox.centerX - liveBox.width * 0.5;
          const minY = liveBox.centerY - liveBox.height * 0.5;
          const ax = minX + anchor.relU * liveBox.width;
          const ay = minY + anchor.relV * liveBox.height;
          this.viewport = {
            x: anchor.screenX - ax * z,
            y: anchor.screenY - ay * z,
            zoom: z,
          };
        }
      } else {
        const liveRect = this.computeLiveWorldRect(anchor.containerId);
        if (liveRect && liveRect.width > 1) {
          const z = clamp(screenSpan.value / liveRect.width, cfg.minZoom, cfg.maxZoom);
          const ax = liveRect.worldX + anchor.relU * liveRect.width;
          const ay = liveRect.worldY + anchor.relV * liveRect.height;
          this.viewport = {
            x: anchor.screenX - ax * z,
            y: anchor.screenY - ay * z,
            zoom: z,
          };
        }
      }
      if (!anyMoving) this.activeAnchor = null;
    }

    if (anyMoving || anyMutated || !this.idleSnapshotCache) {
      this.idleSnapshotCache = this.buildSnapshot();
    }
    this.onFrame(this.idleSnapshotCache, this.viewport);
    return anyMoving;
  }

  private computeLiveWorldRect(
    id: string,
  ): { worldX: number; worldY: number; width: number; height: number } | null {
    const st = this.nodes.get(id);
    if (!st) return null;
    let wx = st.x.value;
    let wy = st.y.value;
    let pid = st.layout.parentId;
    const seen = new Set<string>([id]);
    while (pid && !seen.has(pid)) {
      seen.add(pid);
      const p = this.nodes.get(pid);
      if (!p) break;
      wx += p.x.value;
      wy += p.y.value;
      pid = p.layout.parentId;
    }
    return { worldX: wx, worldY: wy, width: st.w.value, height: st.h.value };
  }

  private computeLiveBoundingBox(
    ids: ReadonlyArray<string>,
  ): { centerX: number; centerY: number; width: number; height: number } | null {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of ids) {
      const r = this.computeLiveWorldRect(id);
      if (!r) continue;
      if (r.worldX < minX) minX = r.worldX;
      if (r.worldY < minY) minY = r.worldY;
      if (r.worldX + r.width > maxX) maxX = r.worldX + r.width;
      if (r.worldY + r.height > maxY) maxY = r.worldY + r.height;
    }
    if (!Number.isFinite(minX)) return null;
    return {
      centerX: (minX + maxX) * 0.5,
      centerY: (minY + maxY) * 0.5,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    };
  }

  private buildSnapshot(): AnimatedSceneSnapshot {
    const highlightNodeSet = this.highlight ? new Set(this.highlight.nodeIds) : null;
    const highlightEdgeSet = this.highlight ? new Set(this.highlight.edgeIds) : null;
    const tensionNodeSet = this.tension
      ? new Set(this.tension.nodeIds ?? [this.tension.nodeId])
      : null;
    const stepMap = new Map<string, number>();
    this.highlight?.steps.forEach((s, idx) => {
      if (!stepMap.has(s.nodeId)) stepMap.set(s.nodeId, idx + 1);
    });

    const nodeById = new Map<string, AnimatedNodeRenderState>();
    const hitBoxes: IndexedNodeBox[] = [];

    const emitNode = (id: string, st: InternalAnimNode): AnimatedNodeRenderState => {
      const existing = nodeById.get(id);
      if (existing) return existing;

      let parentState: AnimatedNodeRenderState | undefined;
      if (st.layout.parentId && this.nodes.has(st.layout.parentId)) {
        parentState = emitNode(st.layout.parentId, this.nodes.get(st.layout.parentId)!);
      }

      const isTension = Boolean(tensionNodeSet?.has(id));
      const tensionMode = isTension ? this.tension!.mode : 'none';
      const tensionProgress = isTension ? this.tension!.progress : 0;

      // Determine intrinsic Z-elevation per approved Liquid Glass table:
      // baseline = 0.0 | resting expanded = 1.0 | selected = 2.0 | hovered = 2.1 | tension = 2.5
      let ownZ = st.layout.projected.isExpandedContainer ? 1.0 : 0.0;
      if (st.selectMix > 0.001) ownZ = Math.max(ownZ, 2.0);
      if (st.hoverMix > 0.001) ownZ = Math.max(ownZ, 2.1);
      if (tensionProgress > 0.001) ownZ = 2.5;

      // Children inside an elevated container inherit foreground Z so they sit crisp ON TOP of parent glass!
      let effectiveZ = ownZ;
      if (parentState) {
        if (parentState.effectiveZ >= 2.0) {
          effectiveZ = Math.max(ownZ, 3.0 + st.layout.depth * 0.05);
        } else if (parentState.effectiveZ >= 1.0) {
          effectiveZ = Math.max(ownZ, 1.2 + st.layout.depth * 0.05);
        }
      }

      const scaleVal =
        st.scale.value *
        (tensionMode === 'split'
          ? 1 + 0.048 * tensionProgress
          : tensionMode === 'absorb'
            ? 1 - 0.03 * tensionProgress
            : 1);

      const rawW = Math.max(36, st.w.value);
      const rawH = Math.max(28, st.h.value);
      const scaledW = rawW * scaleVal;
      const scaledH = rawH * scaleVal;
      const localX = st.x.value - (scaledW - rawW) * 0.5;
      const localY = st.y.value - (scaledH - rawH) * 0.5;

      const worldX = (parentState?.worldX ?? 0) + localX;
      const worldY = (parentState?.worldY ?? 0) + localY;

      const isHighlighted = highlightNodeSet ? highlightNodeSet.has(id) : false;
      const isDimmed = Boolean(highlightNodeSet && !isHighlighted);

      const renderState: AnimatedNodeRenderState = {
        layout: st.layout,
        localX,
        localY,
        worldX,
        worldY,
        width: scaledW,
        height: scaledH,
        opacity: clamp(st.opacity.value, 0, 1),
        scale: scaleVal,
        hoverMix: st.hoverMix,
        selectMix: st.selectMix,
        tensionMode,
        tensionProgress,
        ownZ,
        effectiveZ,
        isHighlighted,
        isDimmed,
        highlightStepNumber: stepMap.get(id),
        isAbsorbingGhost: st.isAbsorbingGhost,
      };

      nodeById.set(id, renderState);
      if (!st.isAbsorbingGhost) {
        hitBoxes.push({
          id,
          parentId: st.layout.parentId,
          depth: st.layout.depth,
          tier: st.layout.projected.node.tier,
          effectiveZ,
          isExpanded: st.layout.projected.isExpandedContainer,
          hasChildren: st.layout.projected.directChildCount > 0,
          worldX,
          worldY,
          width: scaledW,
          height: scaledH,
        });
      }
      return renderState;
    };

    for (const [id, st] of this.nodes.entries()) {
      emitNode(id, st);
    }

    this.hitIndex.rebuild(hitBoxes);

    // Edge relevance split:
    // - Hovering an expanded container's backdrop NEVER highlights edges (only hovering a compact/child card does),
    //   though internal wires strictly inside that hovered container render unblurred in Pass 4 at resting gray.
    // - Intentionally selecting an expanded container's backdrop DOES highlight its internal & connected edges.
    const foregroundEdgeIds = new Set<string>();
    const emphasizedEdgeIds = new Set<string>();

    const hoveredState = this.hoveredNodeId ? nodeById.get(this.hoveredNodeId) : undefined;
    const hoverLeafId =
      hoveredState && !hoveredState.layout.projected.isExpandedContainer
        ? this.hoveredNodeId
        : null;
    const hoverExpandedContainerId =
      hoveredState && hoveredState.layout.projected.isExpandedContainer
        ? this.hoveredNodeId
        : null;

    const selectedState = this.selectedNodeId ? nodeById.get(this.selectedNodeId) : undefined;
    const selectedId = selectedState ? this.selectedNodeId : null;
    const selectedIsExpanded = Boolean(selectedState?.layout.projected.isExpandedContainer);

    const isInsideContainer = (nodeId: string, containerId: string): boolean => {
      let cur = nodeById.get(nodeId);
      const seen = new Set<string>();
      while (cur?.layout.parentId && !seen.has(cur.layout.id)) {
        seen.add(cur.layout.id);
        if (cur.layout.parentId === containerId) return true;
        cur = nodeById.get(cur.layout.parentId);
      }
      return false;
    };

    for (const edge of this.edges) {
      const isHighlightEdge = Boolean(
        highlightEdgeSet &&
          (edge.underlyingEdgeIds.some((uid) => highlightEdgeSet.has(uid)) ||
            (highlightNodeSet?.has(edge.from) && highlightNodeSet?.has(edge.to))),
      );

      const touchesHoveredLeaf =
        hoverLeafId !== null && (edge.from === hoverLeafId || edge.to === hoverLeafId);

      const touchesSelected =
        selectedId !== null &&
        (edge.from === selectedId ||
          edge.to === selectedId ||
          (selectedIsExpanded &&
            (isInsideContainer(edge.from, selectedId) ||
              isInsideContainer(edge.to, selectedId))));

      if (isHighlightEdge || touchesHoveredLeaf || touchesSelected) {
        foregroundEdgeIds.add(edge.id);
        emphasizedEdgeIds.add(edge.id);
        continue;
      }

      // Keep internal wires strictly inside an elevated container unblurred on top of its own glass,
      // but WITHOUT adding them to emphasizedEdgeIds so hovering the backdrop stays calm!
      const nFrom = nodeById.get(edge.from);
      const nTo = nodeById.get(edge.to);
      if (nFrom && nTo) {
        if (
          nFrom.layout.parentId &&
          nFrom.layout.parentId === nTo.layout.parentId &&
          (nodeById.get(nFrom.layout.parentId)?.effectiveZ ?? 0) >= 2.0
        ) {
          foregroundEdgeIds.add(edge.id);
          continue;
        }
        if (
          hoverExpandedContainerId &&
          isInsideContainer(edge.from, hoverExpandedContainerId) &&
          isInsideContainer(edge.to, hoverExpandedContainerId)
        ) {
          foregroundEdgeIds.add(edge.id);
        }
      }
    }

    return {
      nodes: Array.from(nodeById.values()),
      nodeById,
      edges: this.edges,
      foregroundEdgeIds,
      emphasizedEdgeIds,
      highlight: this.highlight,
    };
  }
}

function computeTargetFitInfo(
  nextNodes: ReadonlyArray<SceneNodeLayout>,
  fitTarget: 'ALL' | string,
  canvasSize: { width: number; height: number },
): {
  targetIds: string[];
  centerX: number;
  centerY: number;
  boxWidth: number;
  boxHeight: number;
  targetZoom: number;
} | null {
  const rects = computeWorldRects(nextNodes);
  let targetIds: string[];

  if (fitTarget === 'ALL') {
    const topLevel = nextNodes.filter((n) => !n.parentId).map((n) => n.id);
    targetIds = topLevel.length > 0 ? topLevel : nextNodes.map((n) => n.id);
  } else if (rects.has(fitTarget)) {
    targetIds = [fitTarget];
  } else {
    return null;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const id of targetIds) {
    const r = rects.get(id);
    if (!r) continue;
    if (r.worldX < minX) minX = r.worldX;
    if (r.worldY < minY) minY = r.worldY;
    if (r.worldX + r.width > maxX) maxX = r.worldX + r.width;
    if (r.worldY + r.height > maxY) maxY = r.worldY + r.height;
  }
  if (!Number.isFinite(minX)) return null;

  const boxW = Math.max(1, maxX - minX);
  const boxH = Math.max(1, maxY - minY);
  const fillRatio = fitTarget === 'ALL' ? 0.84 : 0.65;
  const maxZoom = fitTarget === 'ALL' ? 0.88 : 1.15;

  const targetZoom = clamp(
    Math.min((canvasSize.width * fillRatio) / boxW, (canvasSize.height * fillRatio) / boxH),
    FOCAL_PHYSICS_CONFIG.minZoom,
    maxZoom,
  );

  return {
    targetIds,
    centerX: (minX + maxX) * 0.5,
    centerY: (minY + maxY) * 0.5,
    boxWidth: boxW,
    boxHeight: boxH,
    targetZoom,
  };
}

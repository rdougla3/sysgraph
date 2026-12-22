import { useEffect, useRef, useState } from 'react';
import { Minus, Plus, Scan } from 'lucide-react';
import type { ActiveHighlight } from '@sysgraph/schema';
import type { SceneLayoutResult, Viewport } from '../layout/elkLayout.js';
import {
  FOCAL_PHYSICS_CONFIG,
  clamp,
  computeContainerAbsorbZoomThresholds,
  evaluateWheelZoomStep,
  zoomAroundScreenPoint,
  type FocalTransitionAnchor,
  type TensionState,
} from '../layout/focalPhysics.js';
import type { LiquidGlassSettings } from './glassConfig.js';
import { WebGlSceneAnimator, type AnimatedSceneSnapshot } from './sceneAnimator.js';
import { WebGlLiquidGlassRenderer } from './webglRenderer.js';

export interface LayoutTransitionRequest {
  layout: SceneLayoutResult;
  anchor: FocalTransitionAnchor | null;
  fitTarget: 'ALL' | string | null;
  seq: number;
}

export interface WebGlCanvasViewProps {
  transitionRequest: LayoutTransitionRequest | null;
  selectedNodeId: string | null;
  highlight: ActiveHighlight | null;
  glassSettings: LiquidGlassSettings;
  childrenCountByNode: Map<string, number>;
  expandedIds: ReadonlySet<string>;
  drillRootId: string | null;
  onSelectNode: (nodeId: string | null) => void;
  onDoubleClickNode: (nodeId: string) => void;
  onOpenContextMenu: (nodeId: string, clientX: number, clientY: number) => void;
  onFocalSplitOrAbsorb: (
    action: 'split' | 'absorb',
    nodeIds: string | ReadonlyArray<string>,
    anchor: FocalTransitionAnchor,
  ) => void;
  onSaveTopLevelPosition: (nodeId: string, x: number, y: number) => void;
  onTelemetryChange: (zoom: number, tensionHint: string | null) => void;
  onRegisterAnchorResolver?: (
    fn: (nodeId: string, type: 'split' | 'absorb') => FocalTransitionAnchor | null,
  ) => void;
  onWebGlStatusChange?: (errorMessage: string | null) => void;
}

function detectDarkMode(): boolean {
  if (typeof document === 'undefined') return true;
  const dataTheme = document.documentElement.dataset.theme;
  if (dataTheme === 'dark') return true;
  if (dataTheme === 'light') return false;
  if (document.body.classList.contains('vscode-dark')) return true;
  if (document.body.classList.contains('vscode-light')) return false;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
}

export function WebGlCanvasView({
  transitionRequest,
  selectedNodeId,
  highlight,
  glassSettings,
  childrenCountByNode,
  expandedIds,
  drillRootId,
  onSelectNode,
  onDoubleClickNode,
  onOpenContextMenu,
  onFocalSplitOrAbsorb,
  onSaveTopLevelPosition,
  onTelemetryChange,
  onRegisterAnchorResolver,
  onWebGlStatusChange,
}: WebGlCanvasViewProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const minimapRef = useRef<HTMLCanvasElement | null>(null);
  const [webglUnavailable, setWebglUnavailable] = useState(false);

  const rendererRef = useRef<WebGlLiquidGlassRenderer | null>(null);
  const animatorRef = useRef<WebGlSceneAnimator | null>(null);
  const lastSnapshotRef = useRef<AnimatedSceneSnapshot | null>(null);
  const pendingResizeFitRef = useRef<{
    layout: SceneLayoutResult;
    fitTarget: 'ALL' | string;
  } | null>(null);

  const transitionCooldownUntilRef = useRef<number>(0);
  const tensionRelaxTimerRef = useRef<number | null>(null);
  const activeTensionHintRef = useRef<string | null>(null);

  // Latest prop refs for zero-rebind DOM event handlers
  const childrenCountRef = useRef(childrenCountByNode);
  childrenCountRef.current = childrenCountByNode;
  const expandedIdsRef = useRef(expandedIds);
  expandedIdsRef.current = expandedIds;
  const drillRootRef = useRef(drillRootId);
  drillRootRef.current = drillRootId;
  const callbacksRef = useRef({
    onSelectNode,
    onDoubleClickNode,
    onOpenContextMenu,
    onFocalSplitOrAbsorb,
    onSaveTopLevelPosition,
    onTelemetryChange,
  });
  callbacksRef.current = {
    onSelectNode,
    onDoubleClickNode,
    onOpenContextMenu,
    onFocalSplitOrAbsorb,
    onSaveTopLevelPosition,
    onTelemetryChange,
  };

  // Initialize WebGL2 Renderer + Scene Animator + Theme & Resize Observers
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;

    let renderer: WebGlLiquidGlassRenderer;
    try {
      renderer = new WebGlLiquidGlassRenderer(canvas);
    } catch (err) {
      setWebglUnavailable(true);
      onWebGlStatusChange?.(
        err instanceof Error ? err.message : 'WebGL2 context initialization failed.',
      );
      return;
    }

    setWebglUnavailable(false);
    onWebGlStatusChange?.(null);
    renderer.setTheme(detectDarkMode());
    renderer.setGlassSettings(glassSettings);
    rendererRef.current = renderer;

    const animator = new WebGlSceneAnimator((snapshot, viewport) => {
      lastSnapshotRef.current = snapshot;
      renderer.render(snapshot, viewport);
      drawMinimap(minimapRef.current, snapshot, viewport, wrap.clientWidth, wrap.clientHeight);
      callbacksRef.current.onTelemetryChange(viewport.zoom, activeTensionHintRef.current);
    });
    animatorRef.current = animator;

    onRegisterAnchorResolver?.((nodeId, type) => {
      const box = animator.hitIndex.getBox(nodeId);
      if (!box) return null;
      const vp = animator.getViewport();
      return {
        type,
        containerId: nodeId,
        relU: 0.5,
        relV: 0.5,
        screenX: (box.worldX + box.width * 0.5) * vp.zoom + vp.x,
        screenY: (box.worldY + box.height * 0.5) * vp.zoom + vp.y,
      };
    });

    let previousSize: DOMRect | undefined;
    const syncSize = () => {
      const r = wrap.getBoundingClientRect();
      renderer.resize(r.width, r.height, window.devicePixelRatio || 1);
      // Keep the same world point centered when an embedded snapshot is expanded.
      if (import.meta.env.MODE === 'snapshot' && previousSize && lastSnapshotRef.current &&
          (previousSize.width !== r.width || previousSize.height !== r.height)) {
        const vp = animator.getViewport();
        animator.cancelCameraLock();
        animator.setViewportImmediate({
          ...vp,
          x: vp.x + (r.width - previousSize.width) / 2,
          y: vp.y + (r.height - previousSize.height) / 2,
        });
      }
      previousSize = r;
      if (pendingResizeFitRef.current && r.width > 20 && r.height > 20) {
        const deferred = pendingResizeFitRef.current;
        pendingResizeFitRef.current = null;
        animator.transitionToLayout({
          layout: deferred.layout,
          fitTarget: deferred.fitTarget,
          canvasSize: { width: r.width, height: r.height },
        });
      } else {
        animator.requestRender();
      }
    };
    syncSize();

    const ro = new ResizeObserver(syncSize);
    ro.observe(wrap);

    // Watch prefers-color-scheme and VS Code theme attribute mutations per Modern Web Guidance
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const syncTheme = () => {
      renderer.setTheme(detectDarkMode());
      animator.requestRender();
    };
    mq?.addEventListener('change', syncTheme);
    const mo = new MutationObserver(syncTheme);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });

    return () => {
      ro.disconnect();
      mq?.removeEventListener('change', syncTheme);
      mo.disconnect();
      animator.dispose();
      renderer.dispose();
      animatorRef.current = null;
      rendererRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Push live Liquid Glass slider updates directly to GPU uniforms at 120fps
  useEffect(() => {
    if (!rendererRef.current || !animatorRef.current) return;
    rendererRef.current.setGlassSettings(glassSettings);
    animatorRef.current.requestRender();
  }, [glassSettings]);

  // Sync selection & MCP highlight
  useEffect(() => {
    animatorRef.current?.setSelectedNode(selectedNodeId);
  }, [selectedNodeId]);

  useEffect(() => {
    animatorRef.current?.setHighlight(highlight);
  }, [highlight]);

  // Apply new ELK scene layout transitions
  useEffect(() => {
    if (!transitionRequest || !animatorRef.current || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    if (transitionRequest.fitTarget && (rect.width <= 20 || rect.height <= 20)) {
      pendingResizeFitRef.current = {
        layout: transitionRequest.layout,
        fitTarget: transitionRequest.fitTarget,
      };
    } else {
      pendingResizeFitRef.current = null;
    }
    animatorRef.current.transitionToLayout({
      layout: transitionRequest.layout,
      anchor: transitionRequest.anchor,
      fitTarget: transitionRequest.fitTarget,
      canvasSize: { width: rect.width, height: rect.height },
    });
  }, [transitionRequest]);

  // Pointer, Hover, Drag, ContextMenu & Focal Mitosis Wheel Listeners
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;

    let dragMode:
      | null
      | {
          kind: 'pan';
          preserveSelectionOnClick: boolean;
          startClientX: number;
          startClientY: number;
          startVp: Viewport;
          moved: boolean;
        }
      | {
          kind: 'node';
          nodeId: string;
          canDragNode: boolean;
          startClientX: number;
          startClientY: number;
          startNodeX: number;
          startNodeY: number;
          startVp: Viewport;
          moved: boolean;
        } = null;

    let spaceHeld = false;
    let lastClickTime = 0;
    let lastClickNodeId: string | null = null;

    const isInteractiveDomTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        tag === 'BUTTON' ||
        target.isContentEditable
      );
    };

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !isInteractiveDomTarget(e.target)) {
        e.preventDefault();
        if (!spaceHeld) {
          spaceHeld = true;
          if (!dragMode) canvas.style.cursor = 'grab';
        }
      }
    };

    const onWindowKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space' && spaceHeld) {
        spaceHeld = false;
        if (!dragMode) canvas.style.cursor = 'grab';
      }
    };

    const onWindowBlur = () => {
      spaceHeld = false;
    };

    const screenToWorld = (clientX: number, clientY: number, vp: Viewport) => {
      const r = canvas.getBoundingClientRect();
      const sx = clientX - r.left;
      const sy = clientY - r.top;
      return {
        sx,
        sy,
        wx: (sx - vp.x) / vp.zoom,
        wy: (sy - vp.y) / vp.zoom,
      };
    };

    const onPointerDown = (e: PointerEvent) => {
      const animator = animatorRef.current;
      if (!animator) return;
      if (e.button === 2) return; // Right-click handled by contextmenu

      animator.cancelCameraLock();
      const vp = animator.getViewport();

      // Space + Left-Drag or Middle-Click Drag forces unconditional camera pan
      if (spaceHeld || e.button === 1) {
        e.preventDefault();
        canvas.setPointerCapture(e.pointerId);
        dragMode = {
          kind: 'pan',
          preserveSelectionOnClick: true,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startVp: vp,
          moved: false,
        };
        canvas.style.cursor = 'grabbing';
        return;
      }

      const { wx, wy } = screenToWorld(e.clientX, e.clientY, vp);
      const hit = e.button === 0 ? animator.hitIndex.hitTestPoint(wx, wy, vp.zoom) : null;

      if (hit && hit.hitArea === 'menu_button') {
        callbacksRef.current.onOpenContextMenu(hit.nodeId, e.clientX, e.clientY + 6);
        return;
      }

      canvas.setPointerCapture(e.pointerId);

      if (hit && e.button === 0) {
        // Pan-first interaction: plain left-drag anywhere pans the camera; Shift + Drag repositions top-level nodes
        const canDragNode = Boolean(e.shiftKey && !hit.box.parentId && !drillRootRef.current);
        dragMode = {
          kind: 'node',
          nodeId: hit.nodeId,
          canDragNode,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startNodeX: hit.box.worldX,
          startNodeY: hit.box.worldY,
          startVp: vp,
          moved: false,
        };
        if (canDragNode) {
          canvas.style.cursor = 'move';
        }
      } else {
        dragMode = {
          kind: 'pan',
          preserveSelectionOnClick: false,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startVp: vp,
          moved: false,
        };
        canvas.style.cursor = 'grabbing';
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const animator = animatorRef.current;
      if (!animator) return;

      if (dragMode) {
        const dxPx = e.clientX - dragMode.startClientX;
        const dyPx = e.clientY - dragMode.startClientY;
        const threshold = dragMode.kind === 'pan' && dragMode.preserveSelectionOnClick ? 1 : 6;
        if (!dragMode.moved && Math.hypot(dxPx, dyPx) >= threshold) {
          dragMode.moved = true;
        }
        if (!dragMode.moved) return;

        if (dragMode.kind === 'pan' || (dragMode.kind === 'node' && !dragMode.canDragNode)) {
          canvas.style.cursor = 'grabbing';
          animator.setViewportImmediate({
            x: dragMode.startVp.x + dxPx,
            y: dragMode.startVp.y + dyPx,
            zoom: dragMode.startVp.zoom,
          });
        } else if (dragMode.kind === 'node' && dragMode.canDragNode) {
          canvas.style.cursor = 'move';
          const nextWX = dragMode.startNodeX + dxPx / dragMode.startVp.zoom;
          const nextWY = dragMode.startNodeY + dyPx / dragMode.startVp.zoom;
          animator.dragTopLevelNode(dragMode.nodeId, nextWX, nextWY);
        }
        return;
      }

      if (spaceHeld) {
        canvas.style.cursor = 'grab';
        return;
      }

      const vp = animator.getViewport();
      const { wx, wy } = screenToWorld(e.clientX, e.clientY, vp);
      const hit = animator.hitIndex.hitTestPoint(wx, wy, vp.zoom);
      animator.setHoveredNode(hit?.nodeId ?? null);

      if (!hit) {
        canvas.style.cursor = 'grab';
      } else if (e.shiftKey && !hit.box.parentId && !drillRootRef.current) {
        canvas.style.cursor = 'move';
      } else if (hit.box.isExpanded && hit.hitArea === 'body') {
        // Expanded container backdrop is pannable via left-drag
        canvas.style.cursor = 'grab';
      } else {
        canvas.style.cursor = 'pointer';
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const animator = animatorRef.current;
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
      if (!dragMode || !animator) {
        dragMode = null;
        return;
      }

      const finished = dragMode;
      dragMode = null;
      canvas.style.cursor = spaceHeld ? 'grab' : 'grab';

      if (finished.moved) {
        if (finished.kind === 'node' && finished.canDragNode) {
          const box = animator.hitIndex.getBox(finished.nodeId);
          if (box) {
            callbacksRef.current.onSaveTopLevelPosition(finished.nodeId, box.worldX, box.worldY);
          }
        }
        return;
      }

      // Click / Double-Click handling
      if (finished.kind === 'pan') {
        if (!finished.preserveSelectionOnClick) {
          callbacksRef.current.onSelectNode(null);
          lastClickNodeId = null;
        }
      } else if (finished.kind === 'node') {
        const now = performance.now();
        if (lastClickNodeId === finished.nodeId && now - lastClickTime < 340) {
          lastClickNodeId = null;
          callbacksRef.current.onDoubleClickNode(finished.nodeId);
        } else {
          lastClickTime = now;
          lastClickNodeId = finished.nodeId;
          callbacksRef.current.onSelectNode(finished.nodeId);
        }
      }
    };

    const onPointerLeave = () => {
      if (!dragMode) {
        animatorRef.current?.setHoveredNode(null);
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      const animator = animatorRef.current;
      if (!animator) return;
      const vp = animator.getViewport();
      const { wx, wy } = screenToWorld(e.clientX, e.clientY, vp);
      const hit = animator.hitIndex.hitTestPoint(wx, wy, vp.zoom);
      if (hit) {
        callbacksRef.current.onOpenContextMenu(hit.nodeId, e.clientX, e.clientY);
      }
    };

    const scheduleTensionRelax = (
      tension: TensionState,
      cursorScreenX: number,
      cursorScreenY: number,
    ) => {
      if (tensionRelaxTimerRef.current !== null) {
        window.clearTimeout(tensionRelaxTimerRef.current);
      }
      tensionRelaxTimerRef.current = window.setTimeout(() => {
        tensionRelaxTimerRef.current = null;
        const animator = animatorRef.current;
        if (!animator) return;
        const vp = animator.getViewport();
        const box = animator.hitIndex.getBox(tension.nodeId);
        activeTensionHintRef.current = null;
        animator.setTension(null);
        callbacksRef.current.onTelemetryChange(vp.zoom, null);
        const cfg = FOCAL_PHYSICS_CONFIG;
        let relaxedZoom = vp.zoom;
        if (tension.mode === 'split') {
          if (!box) return;
          const safe = (cfg.splitTensionStartPx * cfg.tensionRelaxSafetyFactor) / box.width;
          if (vp.zoom > safe) relaxedZoom = safe;
        } else {
          let tensionStartZoom = tension.tensionStartZoom;
          if (tensionStartZoom === undefined) {
            if (!box) return;
            tensionStartZoom = computeContainerAbsorbZoomThresholds(
              box.width,
              box.height,
              cfg,
            ).tensionStartZoom;
          }
          const safe = tensionStartZoom / cfg.tensionRelaxSafetyFactor;
          if (vp.zoom < safe) relaxedZoom = safe;
        }
        if (Math.abs(relaxedZoom - vp.zoom) > 0.004) {
          animator.setViewportImmediate(
            zoomAroundScreenPoint(vp, cursorScreenX, cursorScreenY, relaxedZoom),
          );
        }
      }, FOCAL_PHYSICS_CONFIG.tensionRelaxDelayMs);
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const animator = animatorRef.current;
      if (!animator || Date.now() < transitionCooldownUntilRef.current) return;

      animator.cancelCameraLock();
      const bounds = canvas.getBoundingClientRect();
      const cursorScreenX = e.clientX - bounds.left;
      const cursorScreenY = e.clientY - bounds.top;

      let rawDeltaY = e.deltaY;
      if (e.deltaMode === 1) rawDeltaY *= 18;
      else if (e.deltaMode === 2) rawDeltaY *= 360;

      const vp = animator.getViewport();
      const worldRects = animator.getWorldRectsMap();

      const decision = evaluateWheelZoomStep({
        viewport: vp,
        canvasWidth: bounds.width,
        canvasHeight: bounds.height,
        cursorScreenX,
        cursorScreenY,
        rawDeltaY,
        isTrackpadPinch: e.ctrlKey || e.metaKey,
        worldRects,
        childrenCountByNode: childrenCountRef.current,
        expandedIds: expandedIdsRef.current,
      });

      if (tensionRelaxTimerRef.current !== null) {
        window.clearTimeout(tensionRelaxTimerRef.current);
        tensionRelaxTimerRef.current = null;
      }

      if (decision.action === 'zoom') {
        const tensionCount = decision.tension?.nodeIds?.length ?? (decision.tension ? 1 : 0);
        const hint = decision.tension
          ? decision.tension.mode === 'split'
            ? `Dividing ${Math.round(decision.tension.progress * 100)}%`
            : tensionCount > 1
              ? `Absorbing ${tensionCount} modules ${Math.round(decision.tension.progress * 100)}%`
              : `Absorbing ${Math.round(decision.tension.progress * 100)}%`
          : null;
        activeTensionHintRef.current = hint;
        animator.setTension(decision.tension);
        animator.setViewportImmediate(decision.nextViewport);
        callbacksRef.current.onTelemetryChange(decision.nextViewport.zoom, hint);
        if (decision.tension) {
          scheduleTensionRelax(decision.tension, cursorScreenX, cursorScreenY);
        }
        return;
      }

      // Focal Mitosis Pop (Split or Absorb)!
      activeTensionHintRef.current = null;
      animator.setTension(null);
      transitionCooldownUntilRef.current =
        Date.now() + FOCAL_PHYSICS_CONFIG.postTransitionCooldownMs;
      callbacksRef.current.onTelemetryChange(vp.zoom, null);
      callbacksRef.current.onFocalSplitOrAbsorb(
        decision.action,
        decision.targetNodeIds ?? decision.targetNodeId,
        decision.anchor,
      );
    };

    // Interactive Corner Minimap click & drag-to-scrub
    const minimap = minimapRef.current;
    let minimapDragging = false;

    const panFromMinimapEvent = (clientX: number, clientY: number) => {
      const animator = animatorRef.current;
      const snap = lastSnapshotRef.current;
      if (!minimap || !animator || !snap) return;

      const tf = computeMinimapTransform(snap, minimap.width, minimap.height);
      if (!tf) return;

      const rect = minimap.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const mx = (clientX - rect.left) * (minimap.width / rect.width);
      const my = (clientY - rect.top) * (minimap.height / rect.height);
      const targetWorldX = (mx - tf.ox) / tf.scale;
      const targetWorldY = (my - tf.oy) / tf.scale;

      const vp = animator.getViewport();
      animator.cancelCameraLock();
      animator.setViewportImmediate({
        x: wrap.clientWidth * 0.5 - targetWorldX * vp.zoom,
        y: wrap.clientHeight * 0.5 - targetWorldY * vp.zoom,
        zoom: vp.zoom,
      });
    };

    const onMinimapPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.button !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      minimapDragging = true;
      minimap?.setPointerCapture(e.pointerId);
      panFromMinimapEvent(e.clientX, e.clientY);
    };

    const onMinimapPointerMove = (e: PointerEvent) => {
      if (!minimapDragging) return;
      e.preventDefault();
      panFromMinimapEvent(e.clientX, e.clientY);
    };

    const onMinimapPointerUp = (e: PointerEvent) => {
      if (!minimapDragging) return;
      minimapDragging = false;
      if (minimap?.hasPointerCapture(e.pointerId)) {
        minimap.releasePointerCapture(e.pointerId);
      }
    };

    window.addEventListener('keydown', onWindowKeyDown);
    window.addEventListener('keyup', onWindowKeyUp);
    window.addEventListener('blur', onWindowBlur);
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('contextmenu', onContextMenu);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    minimap?.addEventListener('pointerdown', onMinimapPointerDown);
    minimap?.addEventListener('pointermove', onMinimapPointerMove);
    minimap?.addEventListener('pointerup', onMinimapPointerUp);
    minimap?.addEventListener('pointercancel', onMinimapPointerUp);

    return () => {
      window.removeEventListener('keydown', onWindowKeyDown);
      window.removeEventListener('keyup', onWindowKeyUp);
      window.removeEventListener('blur', onWindowBlur);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('wheel', onWheel);
      minimap?.removeEventListener('pointerdown', onMinimapPointerDown);
      minimap?.removeEventListener('pointermove', onMinimapPointerMove);
      minimap?.removeEventListener('pointerup', onMinimapPointerUp);
      minimap?.removeEventListener('pointercancel', onMinimapPointerUp);
      if (tensionRelaxTimerRef.current !== null) {
        window.clearTimeout(tensionRelaxTimerRef.current);
      }
    };
  }, []);

  const stepZoomButton = (factor: number) => {
    const animator = animatorRef.current;
    const wrap = wrapRef.current;
    if (!animator || !wrap) return;
    animator.cancelCameraLock();
    const vp = animator.getViewport();
    const nextZ = clamp(
      vp.zoom * factor,
      FOCAL_PHYSICS_CONFIG.minZoom,
      FOCAL_PHYSICS_CONFIG.maxZoom,
    );
    animator.setViewportImmediate(
      zoomAroundScreenPoint(vp, wrap.clientWidth * 0.5, wrap.clientHeight * 0.5, nextZ),
    );
  };

  const handleFitAll = () => {
    const animator = animatorRef.current;
    const snap = lastSnapshotRef.current;
    const wrap = wrapRef.current;
    if (!animator || !snap || !wrap) return;
    animator.transitionToLayout({
      layout: {
        nodes: snap.nodes.map((n) => n.layout),
        edges: snap.edges,
      },
      fitTarget: 'ALL',
      canvasSize: { width: wrap.clientWidth, height: wrap.clientHeight },
    });
  };

  return (
    <div ref={wrapRef} className="sg-canvas-wrap">
      <canvas
        ref={canvasRef}
        className="sg-webgl-canvas"
        aria-label="SysGraph interactive WebGL2 architecture canvas"
      />

      {/* Bottom-left Zoom & Fit Controls */}
      {!webglUnavailable && (
        <div className="sg-canvas-controls" role="group" aria-label="Canvas zoom controls">
          <button
            type="button"
            className="sg-canvas-ctrl-btn"
            aria-label="Zoom in"
            title="Zoom in"
            onClick={() => stepZoomButton(1.28)}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sg-canvas-ctrl-btn"
            aria-label="Zoom out"
            title="Zoom out"
            onClick={() => stepZoomButton(1 / 1.28)}
          >
            <Minus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sg-canvas-ctrl-btn"
            aria-label="Fit view"
            title="Fit view"
            onClick={handleFitAll}
          >
            <Scan size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Bottom-right Interactive Viewport Minimap */}
      {!webglUnavailable && (
        <canvas
          ref={minimapRef}
          width={184}
          height={124}
          className="sg-minimap-canvas"
          role="img"
          aria-label="Interactive viewport minimap — click or drag to pan"
          title="Click or drag to pan viewport"
        />
      )}
    </div>
  );
}

function computeMinimapTransform(
  snapshot: AnimatedSceneSnapshot,
  w: number,
  h: number,
): { scale: number; ox: number; oy: number } | null {
  if (snapshot.nodes.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of snapshot.nodes) {
    if (n.isAbsorbingGhost) continue;
    if (n.worldX < minX) minX = n.worldX;
    if (n.worldY < minY) minY = n.worldY;
    if (n.worldX + n.width > maxX) maxX = n.worldX + n.width;
    if (n.worldY + n.height > maxY) maxY = n.worldY + n.height;
  }
  if (!Number.isFinite(minX)) return null;

  const pad = 10;
  const spanX = Math.max(200, maxX - minX);
  const spanY = Math.max(200, maxY - minY);
  const scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY);
  const ox = (w - spanX * scale) * 0.5 - minX * scale;
  const oy = (h - spanY * scale) * 0.5 - minY * scale;
  return { scale, ox, oy };
}

function drawMinimap(
  canvas: HTMLCanvasElement | null,
  snapshot: AnimatedSceneSnapshot,
  viewport: Viewport,
  viewW: number,
  viewH: number,
): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const tf = computeMinimapTransform(snapshot, w, h);
  if (!tf) return;
  const { scale, ox, oy } = tf;

  for (const n of snapshot.nodes) {
    if (n.isAbsorbingGhost) continue;
    const rx = n.worldX * scale + ox;
    const ry = n.worldY * scale + oy;
    const rw = Math.max(2, n.width * scale);
    const rh = Math.max(1.5, n.height * scale);
    ctx.fillStyle = n.layout.projected.isExpandedContainer
      ? 'rgba(96, 165, 250, 0.16)'
      : 'rgba(148, 163, 184, 0.48)';
    ctx.fillRect(rx, ry, rw, rh);
  }

  // Current viewport frame
  const vx0 = (-viewport.x / viewport.zoom) * scale + ox;
  const vy0 = (-viewport.y / viewport.zoom) * scale + oy;
  const vw = (viewW / viewport.zoom) * scale;
  const vh = (viewH / viewport.zoom) * scale;
  ctx.strokeStyle = 'rgba(96, 165, 250, 0.85)';
  ctx.lineWidth = 1.4;
  ctx.strokeRect(vx0, vy0, vw, vh);
}

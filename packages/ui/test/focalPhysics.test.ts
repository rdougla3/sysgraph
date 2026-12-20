import { describe, expect, it } from 'vitest';
import {
  FOCAL_PHYSICS_CONFIG,
  computeRebasedTargetZoom,
  computeWorldRects,
  evaluateWheelZoomStep,
  type PositionedBoxInput,
} from '../src/layout/focalPhysics.js';

function makeMockNodes(): PositionedBoxInput[] {
  return [
    {
      id: 'service:repo',
      x: 100,
      y: 100,
      width: 820,
      height: 280,
    },
    {
      id: 'group:ui',
      parentId: 'service:repo',
      x: 260,
      y: 60, // worldX = 360, worldY = 160
      width: 235,
      height: 86,
    },
    {
      id: 'group:engine',
      parentId: 'service:repo',
      x: 260,
      y: 170, // worldX = 360, worldY = 270
      width: 235,
      height: 86,
    },
  ];
}

describe('@sysgraph/ui Focal Mitosis surface-tension & depth-first absorption physics', () => {
  it('dampens zoom rate in tension zone and splits ONLY the targeted cell under cursor', () => {
    const nodes = makeMockNodes();
    const worldRects = computeWorldRects(nodes);
    const uiRect = worldRects.get('group:ui')!;
    expect(uiRect.worldX).toBe(360);
    expect(uiRect.worldY).toBe(160);

    const childrenCounts = new Map<string, number>([
      ['service:repo', 2],
      ['group:ui', 12],
      ['group:engine', 16],
    ]);
    const expandedIds = new Set<string>(['service:repo']);

    // Put cursor right over the center of group:ui at zoom = 1.35 (card screen width = 235 * 1.35 = 317.25px -> inside tension zone!)
    const zoom = 1.35;
    const cursorWorldX = uiRect.worldX + uiRect.width * 0.5;
    const cursorWorldY = uiRect.worldY + uiRect.height * 0.5;
    const viewport = { x: 500 - cursorWorldX * zoom, y: 400 - cursorWorldY * zoom, zoom };

    const tensionStep = evaluateWheelZoomStep({
      viewport,
      canvasWidth: 1000,
      canvasHeight: 800,
      cursorScreenX: 500,
      cursorScreenY: 400,
      rawDeltaY: -60,
      isTrackpadPinch: false,
      worldRects,
      childrenCountByNode: childrenCounts,
      expandedIds,
    });

    expect(tensionStep.action).toBe('zoom');
    if (tensionStep.action === 'zoom') {
      expect(tensionStep.tension).not.toBeNull();
      expect(tensionStep.tension?.nodeId).toBe('group:ui');
      expect(tensionStep.tension?.mode).toBe('split');
      // Verify zoom speed was damped compared to unobstructed zoom gain
      const undampedZoom = zoom * Math.exp(60 * FOCAL_PHYSICS_CONFIG.wheelZoomSpeed);
      expect(tensionStep.nextViewport.zoom).toBeLessThan(undampedZoom);
    }

    // Push past splitTriggerPx (410px -> zoom >= 1.745): pops ONLY group:ui!
    const nearPopZoom = 1.72;
    const popVp = { x: 500 - cursorWorldX * nearPopZoom, y: 400 - cursorWorldY * nearPopZoom, zoom: nearPopZoom };
    const popStep = evaluateWheelZoomStep({
      viewport: popVp,
      canvasWidth: 1000,
      canvasHeight: 800,
      cursorScreenX: 500,
      cursorScreenY: 400,
      rawDeltaY: -100,
      isTrackpadPinch: false,
      worldRects,
      childrenCountByNode: childrenCounts,
      expandedIds,
    });

    expect(popStep.action).toBe('split');
    if (popStep.action === 'split') {
      expect(popStep.targetNodeId).toBe('group:ui');
      expect(popStep.anchor.screenX).toBe(500);
      expect(popStep.anchor.screenY).toBe(400);

      // Rebased zoom for a 960x620 expanded box lands comfortably >= splitMinPostZoom and < 1.0!
      const rebased = computeRebasedTargetZoom(popStep.anchor, 960, 620, nearPopZoom);
      expect(rebased).toBeGreaterThanOrEqual(FOCAL_PHYSICS_CONFIG.splitMinPostZoom);
      expect(rebased).toBeLessThan(1.0);
    }
  });

  it('absorbs the deepest expanded child container before absorbing its outer parent service', () => {
    const nodes: PositionedBoxInput[] = [
      {
        id: 'service:repo',
        x: 0,
        y: 0,
        width: 1400,
        height: 900,
      },
      {
        id: 'group:ui',
        parentId: 'service:repo',
        x: 200,
        y: 100,
        width: 920,
        height: 600,
      },
    ];
    const worldRects = computeWorldRects(nodes);
    const expandedIds = new Set<string>(['service:repo', 'group:ui']);
    const childrenCounts = new Map<string, number>([
      ['service:repo', 2],
      ['group:ui', 12],
    ]);

    // Zoom out inside group:ui at zoom = 0.40 (child width = 225 * 0.40 = 90px -> right above 86px absorb trigger)
    const zoom = 0.4;
    const cursorWorldX = 500;
    const cursorWorldY = 350;
    const vp = { x: 600 - cursorWorldX * zoom, y: 400 - cursorWorldY * zoom, zoom };

    const absorbStep = evaluateWheelZoomStep({
      viewport: vp,
      canvasWidth: 1200,
      canvasHeight: 800,
      cursorScreenX: 600,
      cursorScreenY: 400,
      rawDeltaY: 110,
      isTrackpadPinch: false,
      worldRects,
      childrenCountByNode: childrenCounts,
      expandedIds,
    });

    expect(absorbStep.action).toBe('absorb');
    if (absorbStep.action === 'absorb') {
      // Depth-first: absorbs inner group:ui, NOT outer service:repo!
      expect(absorbStep.targetNodeId).toBe('group:ui');
    }
  });

  it('gives 1-2 scroll ticks of zoom-out breathing room after splitting before recombining across small and large containers', () => {
    for (const boxSize of [
      { w: 740, h: 310 },   // Compact 4-file module
      { w: 2100, h: 1450 }, // Large 18-package monorepo container
    ]) {
      const anchor = {
        type: 'split' as const,
        containerId: 'group:target',
        relU: 0.5,
        relV: 0.5,
        screenX: 600,
        screenY: 400,
      };
      const postSplitZoom = computeRebasedTargetZoom(anchor, boxSize.w, boxSize.h, 1.75);
      const worldRects = computeWorldRects([
        { id: 'group:target', x: 0, y: 0, width: boxSize.w, height: boxSize.h },
      ]);
      const expandedIds = new Set<string>(['group:target']);
      const childrenCounts = new Map<string, number>([['group:target', 12]]);

      let vp = {
        x: 600 - boxSize.w * 0.5 * postSplitZoom,
        y: 400 - boxSize.h * 0.5 * postSplitZoom,
        zoom: postSplitZoom,
      };

      // Scroll tick 1 outward (+110): free zoom-out room, does NOT shrink
      const tick1 = evaluateWheelZoomStep({
        viewport: vp,
        canvasWidth: 1200,
        canvasHeight: 800,
        cursorScreenX: 600,
        cursorScreenY: 400,
        rawDeltaY: 110,
        isTrackpadPinch: false,
        worldRects,
        childrenCountByNode: childrenCounts,
        expandedIds,
      });
      expect(tick1.action).toBe('zoom');
      vp = tick1.nextViewport;

      // Scroll tick 2 outward (+110): enters absorb tension warning, STILL does NOT shrink
      const tick2 = evaluateWheelZoomStep({
        viewport: vp,
        canvasWidth: 1200,
        canvasHeight: 800,
        cursorScreenX: 600,
        cursorScreenY: 400,
        rawDeltaY: 110,
        isTrackpadPinch: false,
        worldRects,
        childrenCountByNode: childrenCounts,
        expandedIds,
      });
      expect(tick2.action).toBe('zoom');
      if (tick2.action === 'zoom') {
        expect(tick2.tension?.mode).toBe('absorb');
      }
      vp = tick2.nextViewport;

      // Scroll tick 3 outward (+110): crosses recombine threshold and cleanly absorbs!
      const tick3 = evaluateWheelZoomStep({
        viewport: vp,
        canvasWidth: 1200,
        canvasHeight: 800,
        cursorScreenX: 600,
        cursorScreenY: 400,
        rawDeltaY: 110,
        isTrackpadPinch: false,
        worldRects,
        childrenCountByNode: childrenCounts,
        expandedIds,
      });
      expect(tick3.action).toBe('absorb');
    }
  });

  it('uses a smaller combine threshold and combines ALL expanded modules of the active tier simultaneously when no module is hovered', () => {
    const nodes: PositionedBoxInput[] = [
      { id: 'service:a', tier: 1, x: 0, y: 0, width: 2200, height: 820 },
      { id: 'service:b', tier: 1, x: 2400, y: 0, width: 920, height: 520 },
      {
        id: 'group:ui',
        parentId: 'service:a',
        tier: 2,
        x: 60,
        y: 80,
        width: 920,
        height: 600,
      },
      {
        id: 'group:engine',
        parentId: 'service:a',
        tier: 2,
        x: 1100,
        y: 80,
        width: 920,
        height: 600,
      },
    ];
    const worldRects = computeWorldRects(nodes);
    const expandedIds = new Set<string>(['service:a', 'service:b', 'group:ui', 'group:engine']);
    const childrenCounts = new Map<string, number>([
      ['service:a', 2],
      ['service:b', 4],
      ['group:ui', 12],
      ['group:engine', 14],
    ]);

    // At zoom = 0.48 (just above focused triggerZoom ~0.458), hovering inside group:ui triggers focused single-module combine on a +110 scroll-out:
    const focusedVp = { x: 600 - 400 * 0.48, y: 400 - 300 * 0.48, zoom: 0.48 };
    const focusedDecision = evaluateWheelZoomStep({
      viewport: focusedVp,
      canvasWidth: 1200,
      canvasHeight: 800,
      cursorScreenX: 600,
      cursorScreenY: 400,
      rawDeltaY: 110,
      isTrackpadPinch: false,
      worldRects,
      childrenCountByNode: childrenCounts,
      expandedIds,
    });
    expect(focusedDecision.action).toBe('absorb');
    if (focusedDecision.action === 'absorb') {
      expect(focusedDecision.targetNodeIds).toEqual(['group:ui']);
    }

    // At the EXACT SAME zoom = 0.48, when cursor is on empty space (world (-500, -500), hovering NO module),
    // the smaller unfocused threshold (~0.357) does NOT collapse yet — it enters multi-module absorb tension!
    const unfocusedVp = { x: 100 - -500 * 0.48, y: 100 - -500 * 0.48, zoom: 0.48 };
    const unfocusedAtFocusedZoom = evaluateWheelZoomStep({
      viewport: unfocusedVp,
      canvasWidth: 1200,
      canvasHeight: 800,
      cursorScreenX: 100,
      cursorScreenY: 100,
      rawDeltaY: 110,
      isTrackpadPinch: false,
      worldRects,
      childrenCountByNode: childrenCounts,
      expandedIds,
    });
    expect(unfocusedAtFocusedZoom.action).toBe('zoom');
    if (unfocusedAtFocusedZoom.action === 'zoom') {
      expect(unfocusedAtFocusedZoom.tension?.mode).toBe('absorb');
      // Both Tier 2 modules glow in tension together (and shallower Tier 1 service:b is untouched!)
      expect(unfocusedAtFocusedZoom.tension?.nodeIds).toEqual(['group:ui', 'group:engine']);
    }

    // Scrolling out one more tick past the smaller unfocused threshold combines BOTH Tier 2 modules simultaneously!
    const unfocusedCombineStep = evaluateWheelZoomStep({
      viewport: unfocusedAtFocusedZoom.nextViewport,
      canvasWidth: 1200,
      canvasHeight: 800,
      cursorScreenX: 100,
      cursorScreenY: 100,
      rawDeltaY: 135,
      isTrackpadPinch: false,
      worldRects,
      childrenCountByNode: childrenCounts,
      expandedIds,
    });
    expect(unfocusedCombineStep.action).toBe('absorb');
    if (unfocusedCombineStep.action === 'absorb') {
      expect(unfocusedCombineStep.targetNodeIds).toEqual(['group:ui', 'group:engine']);
      expect(unfocusedCombineStep.anchor.containerIds).toEqual(['group:ui', 'group:engine']);
    }
  });
});

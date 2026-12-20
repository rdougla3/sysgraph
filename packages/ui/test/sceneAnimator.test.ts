import { describe, expect, it } from 'vitest';
import { SystemGraphSchema } from '@sysgraph/schema';
import { computeSceneLayout } from '../src/layout/elkLayout.js';
import { computePresetExpandedIds, computeVisibleSubgraph } from '../src/layout/semanticZoom.js';
import { WebGlSceneAnimator, type AnimatedSceneSnapshot } from '../src/webgl/sceneAnimator.js';
import {
  buildOpticalSceneSchedule,
  computeNodeGlassVisuals,
  partitionOpticalPasses,
} from '../src/webgl/webglRenderer.js';

describe('@sysgraph/ui WebGlSceneAnimator Z-elevation & foreground vs transit edge separation', () => {
  it('assigns agreed Z-hierarchy (0 / 1.0 / 2.0 / 2.1 / >=3.0) and splits foreground vs refracted transit edges', async () => {
    const graph = SystemGraphSchema.parse({
      generatedAt: '2026-12-19T00:00:00.000Z',
      workspaceRoots: [{ id: 'w', name: 'w', path: '/tmp/w' }],
      diffMode: 'off',
      nodes: [
        { id: 'service:a', kind: 'service', tier: 1, label: 'Service A' },
        { id: 'service:b', kind: 'service', tier: 1, label: 'Service B' },
        { id: 'service:c', kind: 'service', tier: 1, label: 'Service C' },
        { id: 'group:a1', kind: 'group', tier: 2, parentId: 'service:a', label: 'Module A1' },
        { id: 'group:b1', kind: 'group', tier: 2, parentId: 'service:b', label: 'Module B1' },
      ],
      edges: [
        // Direct edge attached to service:a / group:a1
        { id: 'e-connected', from: 'group:a1', to: 'service:c', kind: 'connects_to', diffStatus: 'added' },
        // Unrelated transit edge between B and C
        { id: 'e-transit', from: 'group:b1', to: 'service:c', kind: 'connects_to' },
      ],
      stats: {
        totalNodes: 5,
        totalEdges: 2,
        diffCounts: { added: 0, modified: 0, removed: 0 },
      },
    });

    const projected = computeVisibleSubgraph({
      graph,
      expandedIds: computePresetExpandedIds(graph, 2),
      drillRootId: null,
      changedOnly: false,
      blastRadiusRootId: null,
    });
    const layout = await computeSceneLayout(projected, {});

    let latestSnapshot: AnimatedSceneSnapshot | null = null;
    const animator = new WebGlSceneAnimator((snap) => {
      latestSnapshot = snap;
    });

    animator.transitionToLayout({
      layout,
      fitTarget: 'ALL',
      canvasSize: { width: 1200, height: 800 },
    });

    // Resting state: expanded containers service:a & service:b sit at Z=1.0; compact service:c sits at Z=0.0
    expect(latestSnapshot).not.toBeNull();
    expect(latestSnapshot!.nodeById.get('service:a')?.ownZ).toBeCloseTo(1.0, 2);
    expect(latestSnapshot!.nodeById.get('service:b')?.ownZ).toBeCloseTo(1.0, 2);
    expect(latestSnapshot!.nodeById.get('service:c')?.ownZ).toBeCloseTo(0.0, 2);

    // Select service:a and hover service:b, then step animation forward so hoverMix & selectMix converge
    animator.setSelectedNode('service:a');
    animator.setHoveredNode('service:b');
    // Force immediate render frames via setTension/requestRender or inspecting snapshot after stepping
    for (let i = 0; i < 30; i++) {
      animator.stepFrame(0.016);
    }

    const snap = latestSnapshot!;
    const aState = snap.nodeById.get('service:a')!;
    const aChildState = snap.nodeById.get('group:a1')!;
    const bState = snap.nodeById.get('service:b')!;

    // Selected container service:a -> Z ~ 2.0; Hovered container service:b -> Z ~ 2.1 (above selected!)
    expect(aState.ownZ).toBeCloseTo(2.0, 1);
    expect(bState.ownZ).toBeGreaterThan(aState.ownZ);
    expect(bState.ownZ).toBeCloseTo(2.1, 1);

    // Child card inside elevated selected container inherits foreground Z >= 3.0 so its text isn't warped by parent glass!
    expect(aChildState.effectiveZ).toBeGreaterThanOrEqual(3.0);

    // 1. Hovering an expanded container's backdrop (service:a) without selecting anything
    //    must NOT emphasize/highlight internal or outgoing edges!
    animator.setSelectedNode(null);
    animator.setHoveredNode('service:a');
    for (let i = 0; i < 30; i++) {
      animator.stepFrame(0.016);
    }
    expect(latestSnapshot!.emphasizedEdgeIds.size).toBe(0);

    // 2. Hovering a child node inside an expanded container (group:a1) DOES emphasize its connected edges!
    animator.setHoveredNode('group:a1');
    for (let i = 0; i < 30; i++) {
      animator.stepFrame(0.016);
    }
    const connectedEdge = latestSnapshot!.edges.find((e) => e.from === 'group:a1');
    const transitEdge = latestSnapshot!.edges.find((e) => e.from === 'group:b1');
    expect(connectedEdge).toBeDefined();
    expect(transitEdge).toBeDefined();
    expect(latestSnapshot!.emphasizedEdgeIds.has(connectedEdge!.id)).toBe(true);
    expect(latestSnapshot!.emphasizedEdgeIds.has(transitEdge!.id)).toBe(false);

    // 3. Intentionally SELECTING the backdrop of expanded container service:a DOES emphasize its edges!
    animator.setHoveredNode(null);
    animator.setSelectedNode('service:a');
    for (let i = 0; i < 30; i++) {
      animator.stepFrame(0.016);
    }

    const snapSelectedOnly = latestSnapshot!;
    expect(snapSelectedOnly.foregroundEdgeIds.has(connectedEdge!.id)).toBe(true);
    expect(snapSelectedOnly.emphasizedEdgeIds.has(connectedEdge!.id)).toBe(true);
    expect(snapSelectedOnly.foregroundEdgeIds.has(transitEdge!.id)).toBe(false);
    expect(snapSelectedOnly.emphasizedEdgeIds.has(transitEdge!.id)).toBe(false);

    // 4. Animated edges (e.g. diffStatus='added') keep hasAnimatedEdges() active even when springs settle
    expect(animator.hasAnimatedEdges()).toBe(true);

    // 5. Hovering a child module (group:a1, ownZ=2.1) while its parent container (service:a) enters
    //    recombine surface tension (ownZ=2.5) must NEVER sort parent service:a on top of child group:a1!
    //    Instead, service:a renders in Pass 3 and group:a1 renders in Pass 4's foreground glass sub-pass.
    animator.setSelectedNode(null);
    animator.setHoveredNode('group:a1');
    animator.setTension({
      nodeId: 'service:a',
      nodeIds: ['service:a', 'service:b'],
      mode: 'absorb',
      progress: 0.65,
    });
    for (let i = 0; i < 30; i++) {
      animator.stepFrame(0.016);
    }

    const tensionSnap = latestSnapshot!;
    expect(tensionSnap.nodeById.get('service:a')?.ownZ).toBeCloseTo(2.5, 2);
    expect(tensionSnap.nodeById.get('service:b')?.ownZ).toBeCloseTo(2.5, 2);
    expect(tensionSnap.nodeById.get('group:a1')?.ownZ).toBeCloseTo(2.1, 1);
    expect(tensionSnap.nodeById.get('group:a1')?.effectiveZ).toBeGreaterThanOrEqual(3.0);

    const passes = partitionOpticalPasses(tensionSnap.nodes);
    expect(passes.pass3ActiveGlass.map((n) => n.layout.id).sort()).toEqual([
      'service:a',
      'service:b',
    ]);
    expect(passes.pass4ForegroundLayers).toHaveLength(1);
    expect(passes.pass4ForegroundLayers[0]?.glass.map((n) => n.layout.id)).toEqual([
      'group:a1',
    ]);
    expect(passes.pass4ForegroundLayers[0]?.solid.map((n) => n.layout.id)).toEqual([
      'group:b1',
    ]);

    animator.dispose();
  });

  it('maintains C^0 continuous glass visuals and identical global FBO draw sequence when unhovering an expanded module onto a child card', async () => {
    const graph = SystemGraphSchema.parse({
      generatedAt: '2026-12-20T00:00:00.000Z',
      workspaceRoots: [{ id: 'w', name: 'w', path: '/tmp/w' }],
      diffMode: 'working',
      nodes: [
        { id: 'service:pkg', kind: 'service', tier: 1, label: 'Shared Packages', diffStatus: 'modified' },
        {
          id: 'group:static',
          kind: 'group',
          tier: 2,
          parentId: 'service:pkg',
          label: 'src/static',
          diffStatus: 'modified',
        },
        { id: 'file:schema', kind: 'file', tier: 3, parentId: 'group:static', label: 'schema.ts' },
        { id: 'file:web', kind: 'file', tier: 3, parentId: 'group:static', label: 'web.ts' },
        { id: 'file:locale', kind: 'file', tier: 3, parentId: 'group:static', label: 'locale.ts' },
      ],
      edges: [
        { id: 'e-internal', from: 'file:web', to: 'file:locale', kind: 'imports', weight: 2 },
      ],
      stats: {
        totalNodes: 5,
        totalEdges: 1,
        diffCounts: { added: 0, modified: 2, removed: 0 },
      },
    });

    const projected = computeVisibleSubgraph({
      graph,
      expandedIds: computePresetExpandedIds(graph, 3),
      drillRootId: null,
      changedOnly: false,
      blastRadiusRootId: null,
    });
    const layout = await computeSceneLayout(projected, {});

    let latestSnapshot: AnimatedSceneSnapshot | null = null;
    const animator = new WebGlSceneAnimator((snap) => {
      latestSnapshot = snap;
    });
    animator.transitionToLayout({
      layout,
      fitTarget: 'ALL',
      canvasSize: { width: 1200, height: 800 },
    });

    // Hover expanded module group:static until hoverMix converges to 1
    animator.setHoveredNode('group:static');
    for (let i = 0; i < 40; i++) animator.stepFrame(0.016);

    // Move cursor onto child file:schema and trace every frame of group:static's decay 1 -> 0
    animator.setHoveredNode('file:schema');

    const flattenExecutionOrder = (snap: AnimatedSceneSnapshot): string[] => {
      const sched = buildOpticalSceneSchedule(snap);
      const seq: string[] = [];
      for (const layer of [...sched.restingLayers, ...sched.activeLayers]) {
        for (const e of layer.edges) seq.push(`edge:${e.id}`);
        if (layer.solid.length > 0) {
          seq.push(`solid:${layer.solid.map((n) => n.layout.id).sort().join(',')}`);
        }
        if (layer.glass.length > 0) {
          seq.push(`blur+glass:${layer.glass.map((n) => n.layout.id).join(',')}`);
        }
      }
      for (const e of sched.emphasizedEdges) seq.push(`emph:${e.id}`);
      return seq;
    };

    let prevVis = computeNodeGlassVisuals(latestSnapshot!.nodeById.get('group:static')!);
    let orderJustBeforeZero: string[] | null = null;

    for (let i = 0; i < 60; i++) {
      animator.stepFrame(0.012);
      const st = latestSnapshot!.nodeById.get('group:static')!;
      const curVis = computeNodeGlassVisuals(st);

      // Must NEVER undershoot resting expandedBorderGlow (0.16) or snap sharply across 0.05 / 0.02 / 0.01
      expect(curVis.glowStrength).toBeGreaterThanOrEqual(0.16 - 1e-6);
      expect(Math.abs(curVis.glowStrength - prevVis.glowStrength)).toBeLessThan(0.09);
      expect(Math.abs(curVis.glowRgb[0] - prevVis.glowRgb[0])).toBeLessThan(0.15);
      expect(Math.abs(curVis.glowRgb[2] - prevVis.glowRgb[2])).toBeLessThan(0.15);

      if (st.hoverMix > 0 && st.hoverMix < 0.02) {
        orderJustBeforeZero = flattenExecutionOrder(latestSnapshot!);
      }
      prevVis = curVis;
    }

    const finalState = latestSnapshot!.nodeById.get('group:static')!;
    expect(finalState.hoverMix).toBe(0);
    const orderAtZero = flattenExecutionOrder(latestSnapshot!);

    // Global FBO blur & draw sequence right before hoverMix=0 and at hoverMix=0 is 100% identical!
    expect(orderJustBeforeZero).not.toBeNull();
    expect(orderAtZero).toEqual(orderJustBeforeZero);

    // Internal edge e-internal always renders AFTER group:static's glass and BEFORE depth=2 file cards
    const glassIdx = orderAtZero.findIndex((s) => s.startsWith('blur+glass:') && s.includes('group:static'));
    const internalEdgeIdx = orderAtZero.findIndex((s) => s.startsWith('edge:'));
    const solidFilesIdx = orderAtZero.findIndex((s) => s.startsWith('solid:') && s.includes('file:locale'));
    expect(glassIdx).toBeGreaterThanOrEqual(0);
    expect(internalEdgeIdx).toBeGreaterThan(glassIdx);
    expect(solidFilesIdx).toBeGreaterThan(internalEdgeIdx);

    animator.dispose();
  });
});

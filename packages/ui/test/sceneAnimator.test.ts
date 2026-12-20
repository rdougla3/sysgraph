import { describe, expect, it } from 'vitest';
import { SystemGraphSchema } from '@sysgraph/schema';
import { computeSceneLayout } from '../src/layout/elkLayout.js';
import { computePresetExpandedIds, computeVisibleSubgraph } from '../src/layout/semanticZoom.js';
import { WebGlSceneAnimator, type AnimatedSceneSnapshot } from '../src/webgl/sceneAnimator.js';
import { partitionOpticalPasses } from '../src/webgl/webglRenderer.js';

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
});

import { describe, expect, it } from 'vitest';
import { SystemGraphSchema } from '@sysgraph/schema';
import { computeSceneLayout } from '../src/layout/elkLayout.js';
import { computePresetExpandedIds, computeVisibleSubgraph } from '../src/layout/semanticZoom.js';
import {
  planEdgeRoutesAndLabels,
  type CubicBezierSegment,
  type PlannedEdgeLabel,
} from '../src/webgl/edgeRouting.js';
import { WebGlSceneAnimator, type AnimatedSceneSnapshot } from '../src/webgl/sceneAnimator.js';

function approxMeasureLabelWidth(text: string, fontSize: number): number {
  return text.length * fontSize * 0.6;
}

function pillsOverlap(a: PlannedEdgeLabel, b: PlannedEdgeLabel): boolean {
  const dx = Math.abs(a.cx - b.cx);
  const dy = Math.abs(a.cy - b.cy);
  return dx < (a.pillW + b.pillW) * 0.5 + 2 && dy < (a.pillH + b.pillH) * 0.5 + 2;
}

function minRadiusOfCurvature(seg: CubicBezierSegment): number {
  let minR = Infinity;
  for (let i = 0; i <= 160; i++) {
    const t = i / 160;
    const u = 1 - t;
    const dx =
      3 * u * u * (seg.x1 - seg.x0) +
      6 * u * t * (seg.x2 - seg.x1) +
      3 * t * t * (seg.x3 - seg.x2);
    const dy =
      3 * u * u * (seg.y1 - seg.y0) +
      6 * u * t * (seg.y2 - seg.y1) +
      3 * t * t * (seg.y3 - seg.y2);
    const ddx =
      6 * u * (seg.x2 - 2 * seg.x1 + seg.x0) +
      6 * t * (seg.x3 - 2 * seg.x2 + seg.x1);
    const ddy =
      6 * u * (seg.y2 - 2 * seg.y1 + seg.y0) +
      6 * t * (seg.y3 - 2 * seg.y2 + seg.y1);
    const speed = Math.hypot(dx, dy);
    const cross = Math.abs(dx * ddy - dy * ddx);
    if (cross > 1e-5) {
      const r = Math.pow(speed, 3) / cross;
      if (r < minR) minR = r;
    }
  }
  return minR;
}

describe('@sysgraph/ui single fixed center ports, anti-hairpin gentle curves & label deconfliction', () => {
  it('keeps one exact center port per side on every node while gently looping reverse edges and deconflicting labels', async () => {
    const graph = SystemGraphSchema.parse({
      generatedAt: '2026-12-31T00:00:00.000Z',
      workspaceRoots: [{ id: 'ar_fpv', name: 'ar_fpv', path: '/tmp/ar_fpv' }],
      diffMode: 'off',
      nodes: [
        {
          id: 'group:mapping',
          kind: 'group',
          subkind: 'semantic-domain',
          tier: 2,
          label: 'Arena Mapping CLIs',
          summary: 'Single-camera RTK-SfM/MVS reconstructor & mesh evaluator',
        },
        {
          id: 'group:blackbox',
          kind: 'group',
          subkind: 'semantic-domain',
          tier: 2,
          label: 'Flight Blackbox CLIs',
          summary: '18-gate flight blackbox & counterfactual analyzer',
        },
        {
          id: 'group:sitl',
          kind: 'group',
          subkind: 'semantic-domain',
          tier: 2,
          label: 'SITL Bridge, Replay & Loopback Harnesses',
          summary: 'ROS 2 Jazzy SITL bridge, 120 Hz hardware loopback profiler & replay',
        },
        {
          id: 'service:gsd',
          kind: 'service',
          subkind: 'native-executable',
          tier: 1,
          label: 'ar_fpv_gsd',
          summary: 'Standalone Linux HTTP/WebSocket/SQLite daemon',
        },
        {
          id: 'service:core',
          kind: 'service',
          subkind: 'monorepo-packages',
          tier: 1,
          label: 'ar_fpv (Core & Libraries)',
          summary: '8 semantic domains spanning C++20 world-lock core, Vulkan AR & hardware',
        },
      ],
      edges: [
        {
          id: 'e-map-imports',
          from: 'group:mapping',
          to: 'service:core',
          kind: 'imports',
          label: '14 imports',
          weight: 14,
        },
        {
          id: 'e-bb-imports',
          from: 'group:blackbox',
          to: 'service:core',
          kind: 'imports',
          label: '17 imports',
          weight: 17,
        },
        {
          id: 'e-sitl-imports',
          from: 'group:sitl',
          to: 'service:core',
          kind: 'imports',
          label: '20 imports',
          weight: 20,
        },
        {
          id: 'e-sitl-wire-fwd',
          from: 'group:sitl',
          to: 'service:core',
          kind: 'routes_to',
          label: 'UDP: UdpChunkHeader',
          weight: 2,
        },
        {
          id: 'e-core-wire-rev',
          from: 'service:core',
          to: 'group:sitl',
          kind: 'routes_to',
          label: '2 wire streams',
          weight: 2,
        },
        {
          id: 'e-gsd-imports',
          from: 'service:gsd',
          to: 'service:core',
          kind: 'imports',
          label: '2 imports',
          weight: 2,
        },
      ],
      stats: {
        totalNodes: 5,
        totalEdges: 6,
        diffCounts: { added: 0, modified: 0, removed: 0 },
      },
    });

    const projected = computeVisibleSubgraph({
      graph,
      expandedIds: computePresetExpandedIds(graph, 1),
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
      canvasSize: { width: 1400, height: 900 },
    });

    const snap = latestSnapshot!;
    const sitlBox = snap.nodeById.get('group:sitl')!;
    const coreBox = snap.nodeById.get('service:core')!;

    const routes = planEdgeRoutesAndLabels({
      edges: snap.edges,
      nodeById: snap.nodeById,
      emphasizedEdgeIds: snap.emphasizedEdgeIds,
      zoom: 0.75,
      showLabels: true,
      measureLabelWidth: approxMeasureLabelWidth,
    });

    // 1. STRICT SINGLE PORT PER SIDE: every edge touching a node shares the exact same midpoint (x, height * 0.5)!
    for (const pe of snap.edges) {
      const r = routes.get(pe.id)!;
      const nFrom = snap.nodeById.get(pe.from)!;
      const nTo = snap.nodeById.get(pe.to)!;
      const firstSeg = r.segments[0]!;
      const lastSeg = r.segments[r.segments.length - 1]!;

      expect(firstSeg.x0).toBeCloseTo(nFrom.worldX + nFrom.width - 2.5, 5);
      expect(firstSeg.y0).toBeCloseTo(nFrom.worldY + nFrom.height * 0.5, 5);
      expect(lastSeg.x3).toBeCloseTo(nTo.worldX + 2.5, 5);
      expect(lastSeg.y3).toBeCloseTo(nTo.worldY + nTo.height * 0.5, 5);
    }

    // 2. Reverse edge uses gentle U-turn radii (minR >= 30px) without hairpin bends
    const revWire = routes.get('proj:service:core->group:sitl:routes_to')!;
    expect(revWire.isBackwardLoop).toBe(true);
    expect(minRadiusOfCurvature(revWire.segments[0]!)).toBeGreaterThan(30);
    expect(minRadiusOfCurvature(revWire.segments[2]!)).toBeGreaterThan(30);

    // 3. Zero collisions among ALL 6 annotation pills AND zero overlap with compact cards
    const allLabels = Array.from(routes.values())
      .map((r) => r.label)
      .filter((l): l is PlannedEdgeLabel => Boolean(l));
    expect(allLabels).toHaveLength(6);

    for (let i = 0; i < allLabels.length; i++) {
      for (let j = i + 1; j < allLabels.length; j++) {
        expect(pillsOverlap(allLabels[i]!, allLabels[j]!)).toBe(false);
      }
    }

    for (const lbl of allLabels) {
      for (const box of [sitlBox, coreBox, snap.nodeById.get('service:gsd')!]) {
        const overlapX =
          (lbl.pillW + box.width) * 0.5 - Math.abs(lbl.cx - (box.worldX + box.width * 0.5));
        const overlapY =
          (lbl.pillH + box.height) * 0.5 - Math.abs(lbl.cy - (box.worldY + box.height * 0.5));
        expect(overlapX > 0 && overlapY > 0).toBe(false);
      }
    }

    animator.dispose();
  });
});

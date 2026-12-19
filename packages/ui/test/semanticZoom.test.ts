import { describe, expect, it } from 'vitest';
import { SystemGraphSchema } from '@sysgraph/schema';
import {
  computePresetExpandedIds,
  computeVisibleSubgraph,
  deriveToolbarTierSummary,
  zoomToLodTier,
} from '../src/layout/semanticZoom.js';

function makeSampleGraph() {
  return SystemGraphSchema.parse({
    generatedAt: '2026-12-18T00:00:00.000Z',
    workspaceRoots: [{ id: 'app', name: 'app', path: '/tmp/app' }],
    diffMode: 'working',
    nodes: [
      { id: 'deployment_target:cf', kind: 'deployment_target', tier: 0, label: 'Cloudflare' },
      { id: 'service:api', kind: 'service', tier: 1, label: 'API Worker', diffStatus: 'modified' },
      { id: 'database:pg', kind: 'database', tier: 1, label: 'Postgres' },
      { id: 'group:auth', kind: 'group', tier: 2, parentId: 'service:api', label: 'Auth Module', diffStatus: 'modified' },
      { id: 'group:billing', kind: 'group', tier: 2, parentId: 'service:api', label: 'Billing Module', diffStatus: 'added' },
      { id: 'file:login', kind: 'file', tier: 3, parentId: 'group:auth', label: 'login.ts', diffStatus: 'modified' },
      { id: 'file:invoice', kind: 'file', tier: 3, parentId: 'group:billing', label: 'invoice.ts', diffStatus: 'added' },
    ],
    edges: [
      { id: 'e1', from: 'service:api', to: 'deployment_target:cf', kind: 'deploys_to' },
      { id: 'e2', from: 'file:login', to: 'file:invoice', kind: 'imports', diffStatus: 'added' },
      { id: 'e3', from: 'file:invoice', to: 'database:pg', kind: 'connects_to' },
    ],
    stats: {
      totalNodes: 7,
      totalEdges: 3,
      diffCounts: { added: 2, modified: 3, removed: 0 },
    },
  });
}

describe('@sysgraph/ui unified expandedIds, global presets & focal mitosis summaries', () => {
  it('computes global floor presets, mixed +N focal counts, and asymmetric edge projection', () => {
    expect(zoomToLodTier(0.3)).toBe(1);
    expect(zoomToLodTier(0.7)).toBe(2);
    expect(zoomToLodTier(1.1)).toBe(3);

    const graph = makeSampleGraph();

    // Preset Tier 1: collapsed services
    const tier1Ids = computePresetExpandedIds(graph, 1);
    expect(tier1Ids.size).toBe(0);
    expect(deriveToolbarTierSummary(graph, tier1Ids)).toEqual({
      baseTier: 1,
      focalSplitCount: 0,
    });

    const tier1 = computeVisibleSubgraph({
      graph,
      expandedIds: tier1Ids,
      drillRootId: null,
      changedOnly: false,
      blastRadiusRootId: null,
    });
    expect(tier1.nodes.map((p) => p.node.id).sort()).toEqual([
      'database:pg',
      'deployment_target:cf',
      'service:api',
    ]);
    expect(
      tier1.edges.some(
        (e) => e.from === 'service:api' && e.to === 'database:pg' && e.kind === 'connects_to',
      ),
    ).toBe(true);

    // Preset Tier 2 (Modules): service:api expanded, groups collapsed
    const tier2Ids = computePresetExpandedIds(graph, 2);
    expect(tier2Ids.has('service:api')).toBe(true);
    expect(deriveToolbarTierSummary(graph, tier2Ids)).toEqual({
      baseTier: 2,
      focalSplitCount: 0,
    });

    // Focal Mitosis on ONLY group:auth while on Modules floor -> Toolbar reports Modules (+1)!
    const mixedIds = new Set(tier2Ids);
    mixedIds.add('group:auth');
    expect(deriveToolbarTierSummary(graph, mixedIds)).toEqual({
      baseTier: 2,
      focalSplitCount: 1,
    });

    const focalProjected = computeVisibleSubgraph({
      graph,
      expandedIds: mixedIds,
      drillRootId: null,
      changedOnly: false,
      blastRadiusRootId: null,
    });
    // file:login is visible inside expanded group:auth, while group:billing stays compact — and file:login -> group:billing edge snaps cleanly!
    expect(focalProjected.nodes.some((p) => p.node.id === 'file:login')).toBe(true);
    expect(focalProjected.nodes.some((p) => p.node.id === 'file:invoice')).toBe(false);
    expect(
      focalProjected.edges.some(
        (e) =>
          e.from === 'file:login' &&
          e.to === 'group:billing' &&
          e.kind === 'imports' &&
          e.diffStatus === 'added',
      ),
    ).toBe(true);

    // Drill-down into group:auth generates breadcrumbs System > API Worker > Auth Module
    const drilled = computeVisibleSubgraph({
      graph,
      expandedIds: new Set(['group:auth']),
      drillRootId: 'group:auth',
      changedOnly: false,
      blastRadiusRootId: null,
    });
    expect(drilled.breadcrumbs.map((b) => b.label)).toEqual([
      'System',
      'API Worker',
      'Auth Module',
    ]);
    expect(drilled.nodes.some((p) => p.node.id === 'file:login')).toBe(true);
    expect(drilled.nodes.some((p) => p.node.id === 'group:billing')).toBe(true);
  });
});

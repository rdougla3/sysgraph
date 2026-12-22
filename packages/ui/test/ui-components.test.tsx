// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { SystemGraphSchema } from '@sysgraph/schema';
import {
  CanvasNoticeBanner,
  SYSGRAPH_ISSUES_URL,
  SYSGRAPH_REPO_URL,
} from '../src/components/CanvasNoticeBanner.js';
import { ContextMenu } from '../src/components/ContextMenu.js';
import { GlassLabPanel } from '../src/components/GlassLabPanel.js';
import { HighlightBanner } from '../src/components/HighlightBanner.js';
import { InspectorDrawer } from '../src/components/InspectorDrawer.js';
import { TopToolbar } from '../src/components/TopToolbar.js';
import { computeSceneLayout } from '../src/layout/elkLayout.js';
import { DEFAULT_FOCAL_PHYSICS_CONFIG } from '../src/layout/focalPhysics.js';
import { computePresetExpandedIds, computeVisibleSubgraph } from '../src/layout/semanticZoom.js';
import { DEFAULT_LIQUID_GLASS_SETTINGS } from '../src/webgl/glassConfig.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function buildSampleGraph() {
  return SystemGraphSchema.parse({
    generatedAt: '2026-12-18T00:00:00.000Z',
    systemName: 'reactive-apply',
    workspaceRoots: [{ id: 'ra', name: 'reactive-apply', path: '/home/dougl/Git/reactive-apply' }],
    diffMode: 'working',
    nodes: [
      { id: 'deployment_target:cloudflare', kind: 'deployment_target', tier: 0, label: 'Cloudflare Edge' },
      {
        id: 'service:cf-worker:applicant-dashboard',
        kind: 'service',
        subkind: 'cloudflare-worker',
        tier: 1,
        label: 'applicant-dashboard',
        summary: 'Main Cloudflare Worker API',
        sourceLocation: { filePath: 'wrangler.jsonc', line: 1 },
        diffStatus: 'modified',
        childDiffCounts: { added: 1, modified: 2, removed: 0 },
      },
      {
        id: 'database:r2:applicant-dashboard',
        kind: 'database',
        subkind: 'cloudflare-r2',
        tier: 1,
        label: 'applicant-dashboard (R2)',
      },
      {
        id: 'group:pkg:ra:auth',
        kind: 'group',
        subkind: 'workspace-package',
        tier: 2,
        parentId: 'service:cf-worker:applicant-dashboard',
        label: '@reactive-resume/auth',
        diffStatus: 'modified',
      },
      {
        id: 'group:pkg:ra:db',
        kind: 'group',
        subkind: 'workspace-package',
        tier: 2,
        parentId: 'service:cf-worker:applicant-dashboard',
        label: '@reactive-resume/db',
        diffStatus: 'added',
      },
    ],
    edges: [
      {
        id: 'e1',
        from: 'service:cf-worker:applicant-dashboard',
        to: 'deployment_target:cloudflare',
        kind: 'deploys_to',
      },
      {
        id: 'e2',
        from: 'service:cf-worker:applicant-dashboard',
        to: 'database:r2:applicant-dashboard',
        kind: 'connects_to',
        label: 'env.BUCKET',
      },
      {
        id: 'e3',
        from: 'group:pkg:ra:auth',
        to: 'group:pkg:ra:db',
        kind: 'imports',
        diffStatus: 'added',
      },
    ],
    stats: {
      totalNodes: 5,
      totalEdges: 3,
      diffCounts: { added: 1, modified: 2, removed: 0 },
    },
  });
}

describe('@sysgraph/ui ELK serializable scene layout & UI controls', () => {
  it('computes hierarchical ELK scene coordinates with parents ordered before children', async () => {
    const graph = buildSampleGraph();
    const projected = computeVisibleSubgraph({
      graph,
      expandedIds: computePresetExpandedIds(graph, 2),
      drillRootId: null,
      changedOnly: false,
      blastRadiusRootId: null,
    });

    const laidOut = await computeSceneLayout(projected, {});

    expect(laidOut.nodes.length).toBe(5);
    const parentIdx = laidOut.nodes.findIndex(
      (n) => n.id === 'service:cf-worker:applicant-dashboard',
    );
    const childIdx = laidOut.nodes.findIndex((n) => n.id === 'group:pkg:ra:auth');
    expect(parentIdx).toBeGreaterThanOrEqual(0);
    expect(childIdx).toBeGreaterThan(parentIdx);
    expect(laidOut.nodes[childIdx]?.parentId).toBe('service:cf-worker:applicant-dashboard');
    expect(laidOut.nodes[childIdx]!.x).toBeGreaterThan(0);
    expect(laidOut.nodes[childIdx]!.y).toBeGreaterThan(0);
  });

  it('renders accessible toolbar (+N focal pill & Glass Lab), highlight pills, inspector, context menu, and Glass Lab sliders', () => {
    const graph = buildSampleGraph();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const onSelectPreset = vi.fn();
    const onToggleGlassLab = vi.fn();
    const onCopyMcp = vi.fn();
    const onFocusStep = vi.fn();
    const onChangeGlass = vi.fn();

    act(() => {
      root.render(
        <div>
          <TopToolbar
            breadcrumbs={[
              { id: null, label: 'reactive-apply' },
              { id: 'service:cf-worker:applicant-dashboard', label: 'applicant-dashboard' },
            ]}
            onSelectBreadcrumb={() => undefined}
            baseTier={2}
            focalSplitCount={1}
            onSelectPresetTier={onSelectPreset}
            diffMode="working"
            onSetDiffMode={() => undefined}
            changedOnly={false}
            onToggleChangedOnly={() => undefined}
            diffCounts={graph.stats.diffCounts}
            connected={true}
            glassLabOpen={true}
            onToggleGlassLab={onToggleGlassLab}
            onOpenSearch={() => undefined}
            onRefresh={() => undefined}
          />
          <GlassLabPanel
            open={true}
            glassSettings={DEFAULT_LIQUID_GLASS_SETTINGS}
            physicsSettings={DEFAULT_FOCAL_PHYSICS_CONFIG}
            onChangeGlass={onChangeGlass}
            onChangePhysics={() => undefined}
            onResetDefaults={() => undefined}
            onCopyConfigJson={async () => true}
            onClose={() => undefined}
          />
          <HighlightBanner
            highlight={{
              id: 'hl-2',
              title: 'Auth to R2 Request Flow',
              nodeIds: ['service:cf-worker:applicant-dashboard'],
              edgeIds: [],
              steps: [{ nodeId: 'service:cf-worker:applicant-dashboard', label: 'Edge Worker' }],
              createdAt: '2026-12-18T00:00:00.000Z',
            }}
            onFocusNode={onFocusStep}
            onClear={() => undefined}
          />
          <InspectorDrawer
            graph={graph}
            node={graph.nodes[1]!}
            hasChildren={true}
            isExpandedInPlace={false}
            onClose={() => undefined}
            onSelectNode={() => undefined}
            onDrillDown={() => undefined}
            onToggleExpandInPlace={() => undefined}
            onCopyMcpRef={onCopyMcp}
            onOpenFile={() => undefined}
            onShowBlastRadius={() => undefined}
          />
        </div>,
      );
    });

    const toolbar = container.querySelector('[role="toolbar"]');
    expect(toolbar).not.toBeNull();
    expect(container.querySelector('.sg-focal-pill')?.textContent).toBe('+1');

    const labBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Glass Lab'),
    );
    expect(labBtn).toBeDefined();
    expect(labBtn?.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      labBtn!.click();
    });
    expect(onToggleGlassLab).toHaveBeenCalledTimes(1);

    const filesBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Files',
    );
    expect(filesBtn).toBeDefined();
    act(() => {
      filesBtn!.click();
    });
    expect(onSelectPreset).toHaveBeenCalledWith(3);

    const stepBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Edge Worker'),
    );
    expect(stepBtn).toBeDefined();
    act(() => {
      stepBtn!.click();
    });
    expect(onFocusStep).toHaveBeenCalledWith('service:cf-worker:applicant-dashboard');

    const copyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Copy MCP Reference'),
    );
    expect(copyBtn).toBeDefined();
    act(() => {
      copyBtn!.click();
    });
    expect(onCopyMcp).toHaveBeenCalledTimes(1);

    const refractionSlider = container.querySelector<HTMLInputElement>('#sg-lab-refraction');
    expect(refractionSlider).not.toBeNull();

    act(() => {
      root.render(
        <ContextMenu
          menu={{
            node: graph.nodes[1]!,
            hasChildren: true,
            isExpandedInPlace: true,
            x: 100,
            y: 100,
          }}
          onClose={() => undefined}
          onDrillDown={() => undefined}
          onToggleExpandInPlace={() => undefined}
          onCopyMcpRef={() => undefined}
          onShowBlastRadius={() => undefined}
          onOpenFile={() => undefined}
        />,
      );
    });
    expect(container.textContent).toContain('Collapse in-place');
    expect(container.textContent).not.toContain('Expand in-place');

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('renders distinct WebGL2-unavailable and unsupported-workspace notice banners with GitHub / browser actions', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onOpenExternal = vi.fn();

    // 1. WebGL2 unavailable banner with external browser fallback
    act(() => {
      root.render(
        <CanvasNoticeBanner
          kind="webgl_unavailable"
          standaloneBrowserUrl="http://127.0.0.1:43210/?token=abc"
          onOpenExternalUrl={onOpenExternal}
        />,
      );
    });

    expect(container.textContent).toContain('WebGL2 GPU Acceleration Unavailable');
    const browserBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open Canvas in External Browser'),
    );
    expect(browserBtn).toBeDefined();
    act(() => {
      browserBtn!.click();
    });
    expect(onOpenExternal).toHaveBeenCalledWith('http://127.0.0.1:43210/?token=abc');

    // 2. Non-empty workspace with 0 parsable nodes -> GitHub feature request / PR CTA
    onOpenExternal.mockClear();
    act(() => {
      root.render(
        <CanvasNoticeBanner
          kind="no_parsable_content"
          scannedFiles={14}
          onOpenExternalUrl={onOpenExternal}
        />,
      );
    });

    expect(container.textContent).toContain('No Supported Languages or Manifests Detected');
    expect(container.textContent).toContain('14 files');
    const requestBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Request Language or Framework'),
    );
    const contributeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Contribute on GitHub'),
    );
    expect(requestBtn).toBeDefined();
    expect(contributeBtn).toBeDefined();
    act(() => {
      requestBtn!.click();
      contributeBtn!.click();
    });
    expect(onOpenExternal).toHaveBeenNthCalledWith(1, SYSGRAPH_ISSUES_URL);
    expect(onOpenExternal).toHaveBeenNthCalledWith(2, SYSGRAPH_REPO_URL);

    act(() => {
      root.unmount();
    });
    container.remove();
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { SystemGraphSchema } from '@sysgraph/schema';
import { ElkWorkerClient } from '../src/layout/elkWorkerClient.js';
import { computePresetExpandedIds, computeVisibleSubgraph } from '../src/layout/semanticZoom.js';

describe('@sysgraph/ui ElkWorkerClient Webview worker error resilience', () => {
  const originalWorker = globalThis.Worker;

  afterEach(() => {
    globalThis.Worker = originalWorker;
  });

  it('recovers seamlessly to main-thread layout when a sandboxed Webview Worker fires async onerror', async () => {
    // Simulate VS Code Webview / restricted origin where `new Worker()` succeeds synchronously
    // but fires `onerror` asynchronously after `postMessage`.
    class FailingWebviewWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      postMessage(): void {
        setTimeout(() => {
          this.onerror?.({ preventDefault() {} } as unknown as ErrorEvent);
        }, 5);
      }
      terminate(): void {}
    }

    globalThis.Worker = FailingWebviewWorker as unknown as typeof Worker;

    const graph = SystemGraphSchema.parse({
      generatedAt: '2026-12-19T00:00:00.000Z',
      workspaceRoots: [{ id: 'demo', name: 'demo', path: '/tmp/demo' }],
      diffMode: 'off',
      nodes: [
        { id: 'service:api', kind: 'service', tier: 1, label: 'API' },
        { id: 'database:db', kind: 'database', tier: 1, label: 'DB' },
      ],
      edges: [{ id: 'e1', from: 'service:api', to: 'database:db', kind: 'connects_to' }],
      stats: {
        totalNodes: 2,
        totalEdges: 1,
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

    const client = new ElkWorkerClient();
    const result = await client.layout(projected, {});
    expect(result.nodes.length).toBe(2);
    expect(result.edges.length).toBe(1);
    client.dispose();
  });
});

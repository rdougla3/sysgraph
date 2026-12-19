import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerToClientMessage } from '@sysgraph/schema';
import {
  SysGraphDaemon,
  SysGraphEngine,
  createSysGraphMcpServer,
  resolveWorkspaceTargetPath,
  type ResolvedFileTarget,
} from '../src/index.js';

const tempDirs: string[] = [];
const activeDaemons: SysGraphDaemon[] = [];

afterEach(async () => {
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@sysgraph/engine daemon & 3-way MCP server', () => {
  it('enforces session-token auth and bridges MCP read/write/canvas-control tools to WebSocket clients', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sysgraph-mcp-daemon-'));
    tempDirs.push(repoDir);

    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'demo-worker',
        main: 'src/index.ts',
        d1_databases: [{ binding: 'DB', database_name: 'demo-d1' }],
      }),
    );
    await fs.writeFile(
      path.join(repoDir, 'src/helper.ts'),
      'export const greet = () => "hi";\n',
    );
    await fs.writeFile(
      path.join(repoDir, 'src/index.ts'),
      'import { greet } from "./helper.js";\nexport default { fetch() { return new Response(greet()); } };\n',
    );

    const daemon = new SysGraphDaemon({
      rootPaths: [repoDir],
      watchFiles: false,
      registerInCache: true,
    });
    activeDaemons.push(daemon);
    const info = await daemon.start();

    // 1. Unauthenticated HTTP requests must be rejected (401)
    const unauthRes = await fetch(`http://127.0.0.1:${info.port}/api/graph`);
    expect(unauthRes.status).toBe(401);

    // 2. Connect authenticated WebSocket canvas client and capture streamed messages
    const receivedMessages: ServerToClientMessage[] = [];
    const ws = new WebSocket(info.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as ServerToClientMessage;
        receivedMessages.push(msg);
        if (msg.type === 'graph_snapshot' && receivedMessages.length === 1) {
          resolve();
        }
      });
    });

    // 3. Connect separate MCP client (simulating stdio MCP process discovering the running daemon via registry!)
    const standaloneMcpEngine = new SysGraphEngine({ rootPaths: [repoDir] });
    const mcpServer = createSysGraphMcpServer({
      engine: standaloneMcpEngine,
      rootPaths: [repoDir],
    });
    const mcpClient = new Client({ name: 'test-agent', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      mcpServer.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);

    // 4. Test Read MCP tools
    const overviewRes = await mcpClient.callTool({
      name: 'get_system_overview',
      arguments: { maxTier: 2 },
    });
    const overviewText = (overviewRes.content as Array<{ type: string; text: string }>)[0]!.text;
    const overview = JSON.parse(overviewText);
    expect(overview.nodes.some((n: { id: string }) => n.id === 'service:cf-worker:demo-worker')).toBe(
      true,
    );

    const detailsRes = await mcpClient.callTool({
      name: 'get_node_details',
      arguments: { nodeId: 'sysgraph://node/service:cf-worker:demo-worker' },
    });
    const details = JSON.parse(
      (detailsRes.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    expect(details.node.label).toBe('demo-worker');

    const blastRes = await mcpClient.callTool({
      name: 'get_blast_radius',
      arguments: { nodeId: 'database:d1:demo-d1', maxDepth: 2 },
    });
    const blast = JSON.parse((blastRes.content as Array<{ type: string; text: string }>)[0]!.text);
    expect(
      blast.upstreamDependents.some(
        (u: { nodeId: string }) => u.nodeId === 'service:cf-worker:demo-worker',
      ),
    ).toBe(true);

    // 5. Test Write MCP tools -> writes .sysgraph.yaml AND pushes live graph_snapshot to WebSocket!
    const nextSnapshotPromise = waitForWsMessage(ws, 'graph_snapshot');
    await mcpClient.callTool({
      name: 'annotate_node',
      arguments: {
        id: 'deployment_target:onprem-box',
        kind: 'deployment_target',
        tier: 0,
        label: 'Home Lab Proxmox',
        summary: 'Self-hosted Docker & Postgres host',
      },
    });
    const updatedSnapshot = await nextSnapshotPromise;
    expect(updatedSnapshot.type).toBe('graph_snapshot');
    if (updatedSnapshot.type === 'graph_snapshot') {
      expect(
        updatedSnapshot.graph.nodes.some((n) => n.id === 'deployment_target:onprem-box'),
      ).toBe(true);
    }

    // 6. Test Live Canvas Control MCP tools (`highlight_path` & `focus_node`)
    const highlightPromise = waitForWsMessage(ws, 'highlight_update');
    await mcpClient.callTool({
      name: 'highlight_path',
      arguments: {
        title: 'Edge Request Flow',
        summary: 'Worker reads from D1 SQLite',
        nodeIds: ['service:cf-worker:demo-worker', 'database:d1:demo-d1'],
      },
    });
    const hlMsg = await highlightPromise;
    expect(hlMsg.type).toBe('highlight_update');
    if (hlMsg.type === 'highlight_update') {
      expect(hlMsg.highlight?.title).toBe('Edge Request Flow');
      expect(hlMsg.highlight?.edgeIds.length).toBeGreaterThanOrEqual(1);
    }

    const focusPromise = waitForWsMessage(ws, 'focus_command');
    await mcpClient.callTool({
      name: 'focus_node',
      arguments: {
        nodeId: 'service:cf-worker:demo-worker',
        expandInPlace: true,
      },
    });
    const focusMsg = await focusPromise;
    expect(focusMsg.type).toBe('focus_command');
    if (focusMsg.type === 'focus_command') {
      expect(focusMsg.command.nodeId).toBe('service:cf-worker:demo-worker');
      expect(focusMsg.command.expandInPlace).toBe(true);
    }

    ws.close();
    await mcpClient.close();
  });

  it('bridges browser WebSocket open_file requests to Extension Host callback and resolves directory entrypoints', async () => {
    const repoA = await fs.mkdtemp(path.join(os.tmpdir(), 'sysgraph-repo-a-'));
    const repoB = await fs.mkdtemp(path.join(os.tmpdir(), 'sysgraph-repo-b-'));
    tempDirs.push(repoA, repoB);

    await fs.mkdir(path.join(repoB, 'src/http'), { recursive: true });
    await fs.writeFile(path.join(repoB, 'src/http/index.ts'), 'export const ok = true;\n');

    // Directory target resolves automatically to src/http/index.ts
    const dirTarget = resolveWorkspaceTargetPath([repoA, repoB], {
      filePath: 'src/http',
      repoId: path.basename(repoB),
    });
    expect(dirTarget?.isDirectory).toBe(false);
    expect(dirTarget?.absPath).toBe(path.join(repoB, 'src/http/index.ts'));

    const openedTargets: ResolvedFileTarget[] = [];
    let openResolve!: () => void;
    const openedPromise = new Promise<void>((resolve) => {
      openResolve = resolve;
    });

    const daemon = new SysGraphDaemon({
      rootPaths: [repoB],
      watchFiles: false,
      registerInCache: false,
      onOpenFile: (target) => {
        openedTargets.push(target);
        openResolve();
      },
    });
    activeDaemons.push(daemon);
    const info = await daemon.start();

    const ws = new WebSocket(info.wsUrl);
    await waitForWsMessage(ws, 'graph_snapshot');
    ws.send(
      JSON.stringify({
        type: 'open_file',
        filePath: 'src/http/index.ts',
        line: 1,
      }),
    );
    await openedPromise;

    expect(openedTargets.length).toBe(1);
    expect(openedTargets[0]?.absPath).toBe(path.join(repoB, 'src/http/index.ts'));
    expect(openedTargets[0]?.line).toBe(1);
    ws.close();
  });
});

function waitForWsMessage(
  ws: WebSocket,
  expectedType: ServerToClientMessage['type'],
): Promise<ServerToClientMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${expectedType}`)), 4000);
    const listener = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(String(raw)) as ServerToClientMessage;
      if (msg.type === expectedType) {
        clearTimeout(timer);
        ws.off('message', listener);
        resolve(msg);
      }
    };
    ws.on('message', listener);
  });
}

import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  DiffModeSchema,
  EdgeKindSchema,
  NodeKindSchema,
  ZoomTierSchema,
  parseMcpNodeReference,
  type ActiveHighlight,
  type FocusCommand,
} from '@sysgraph/schema';
import type { SysGraphDaemon } from '../server/daemon.js';
import { findActiveDaemon } from '../server/daemon-registry.js';
import { SysGraphEngine } from '../workspace/engine.js';

export interface CreateMcpServerOptions {
  engine: SysGraphEngine;
  rootPaths: string[];
  /** Optional direct reference when running in-process alongside a SysGraphDaemon */
  inProcessDaemon?: SysGraphDaemon;
}

export function createSysGraphMcpServer(opts: CreateMcpServerOptions): McpServer {
  const { engine, rootPaths, inProcessDaemon } = opts;

  const server = new McpServer({
    name: 'sysgraph',
    version: '0.1.0',
  });

  async function notifyDaemonRefresh(): Promise<boolean> {
    if (inProcessDaemon) {
      await inProcessDaemon.triggerRefresh();
      return true;
    }
    const active = await findActiveDaemon(rootPaths);
    if (!active) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${active.port}/api/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${active.token}` },
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function dispatchDaemonHighlight(highlight: ActiveHighlight | null): Promise<boolean> {
    if (inProcessDaemon) {
      inProcessDaemon.setHighlight(highlight);
      return true;
    }
    const active = await findActiveDaemon(rootPaths);
    if (!active) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${active.port}/api/highlight`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${active.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ highlight }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function dispatchDaemonFocus(command: FocusCommand): Promise<boolean> {
    if (inProcessDaemon) {
      inProcessDaemon.sendFocusCommand(command);
      return true;
    }
    const active = await findActiveDaemon(rootPaths);
    if (!active) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${active.port}/api/focus`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${active.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(command),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // =========================================================================
  // 1. READ TOOLS
  // =========================================================================

  server.tool(
    'get_system_overview',
    'Return the zoomed-out architecture graph (Infrastructure, CI Pipelines, Services, Databases, and Module Groups) plus live Git architectural diff statistics.',
    {
      maxTier: z
        .union([z.literal(0), z.literal(1), z.literal(2)])
        .default(2)
        .describe('Maximum semantic zoom tier to include (0=Infra/CI, 1=Services/DBs, 2=Modules/Packages)'),
    },
    async ({ maxTier }) => {
      await engine.rebuild();
      const overview = await engine.getSystemOverview(maxTier);
      return {
        content: [{ type: 'text', text: JSON.stringify(overview, null, 2) }],
      };
    },
  );

  server.tool(
    'get_node_details',
    'Inspect full metadata, source file location, children, and incoming/outgoing edges for a node ID or sysgraph://node/<id> reference.',
    {
      nodeId: z
        .string()
        .describe('Node ID (e.g. "service:cf-worker:my-worker") or sysgraph://node/<id> URI'),
    },
    async ({ nodeId }) => {
      const details = await engine.getNodeDetails(nodeId);
      if (!details) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Node not found: ${nodeId}` }],
        };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
      };
    },
  );

  server.tool(
    'get_blast_radius',
    'Compute upstream dependents and downstream dependencies within maxDepth hops of a given node.',
    {
      nodeId: z.string().describe('Node ID or sysgraph://node/<id> URI'),
      maxDepth: z.number().int().min(1).max(5).default(2),
    },
    async ({ nodeId, maxDepth }) => {
      const radius = await engine.getBlastRadius(nodeId, maxDepth);
      if (!radius) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Node not found: ${nodeId}` }],
        };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(radius, null, 2) }],
      };
    },
  );

  server.tool(
    'get_architectural_diff',
    'Return structural graph changes (added, modified, removed services, modules, files, and cross-boundary dependency edges) vs HEAD or a branch.',
    {
      mode: DiffModeSchema.default('working').describe('"working" (vs HEAD) or "branch" (vs baseRef/main)'),
      baseRef: z.string().optional().describe('Optional Git ref to diff against (e.g. "main")'),
    },
    async ({ mode, baseRef }) => {
      const diff = await engine.getArchitecturalDiff(mode, baseRef);
      return {
        content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }],
      };
    },
  );

  // =========================================================================
  // 2. WRITE TOOLS (.sysgraph.yaml semantic enrichment & custom infra)
  // =========================================================================

  server.tool(
    'upsert_semantic_group',
    'Create or update a semantic domain group in .sysgraph.yaml by grouping files/nodes via glob patterns (e.g. ["packages/auth/**", "apps/server/src/auth/**"]).',
    {
      id: z.string().describe('Stable group ID, e.g. "group:authentication"'),
      label: z.string().describe('Human-friendly domain title'),
      summary: z.string().optional().describe('Concise 1-line architectural summary'),
      parentId: z.string().optional().describe('Optional parent service node ID'),
      repoId: z.string().optional().describe('Optional repository ID in multi-root workspaces'),
      members: z.array(z.string()).min(1).describe('Workspace-relative file globs or explicit node IDs'),
      tags: z.array(z.string()).default([]),
    },
    async (args) => {
      const graph = await engine.upsertSemanticGroup(args);
      const liveSynced = await notifyDaemonRefresh();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                groupId: args.id.startsWith('group:') ? args.id : `group:${args.id}`,
                configPath: engine.getConfigStore().getPath(),
                liveCanvasUpdated: liveSynced,
                totalNodes: graph.stats.totalNodes,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'annotate_node',
    'Add a summary/label/tags to an existing parsed node OR declare a custom infrastructure/service/database node in .sysgraph.yaml (e.g. an external on-prem server or unsupported CI pipeline).',
    {
      id: z.string().describe('Existing node ID to enrich or new custom node ID (e.g. "deployment_target:onprem-proxmox")'),
      kind: NodeKindSchema.optional(),
      subkind: z.string().optional(),
      tier: ZoomTierSchema.optional(),
      label: z.string().optional(),
      summary: z.string().optional(),
      parentId: z.string().optional(),
      repoId: z.string().optional(),
      filePath: z.string().optional(),
      tags: z.array(z.string()).optional(),
      hidden: z.boolean().optional().describe('Set true to hide noisy nodes from the graph'),
    },
    async (args) => {
      const normalizedId = parseMcpNodeReference(args.id);
      await engine.annotateNode({ ...args, id: normalizedId });
      const liveSynced = await notifyDaemonRefresh();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                nodeId: normalizedId,
                configPath: engine.getConfigStore().getPath(),
                liveCanvasUpdated: liveSynced,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'upsert_custom_edge',
    'Declare a custom architectural relationship in .sysgraph.yaml (e.g. Cloudflare Worker -> HTTPS tunnel -> On-Prem Nginx container, or dynamic RPC/Webhook links).',
    {
      from: z.string().describe('Source node ID'),
      to: z.string().describe('Target node ID'),
      kind: EdgeKindSchema.default('calls'),
      label: z.string().optional().describe('Short edge label, e.g. "Cloudflare Tunnel /api/*"'),
      summary: z.string().optional(),
    },
    async (args) => {
      const from = parseMcpNodeReference(args.from);
      const to = parseMcpNodeReference(args.to);
      await engine.upsertCustomEdge({ ...args, from, to });
      const liveSynced = await notifyDaemonRefresh();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                from,
                to,
                kind: args.kind,
                liveCanvasUpdated: liveSynced,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'remove_override',
    'Remove a custom node, semantic group, or custom edge override from .sysgraph.yaml by ID.',
    {
      id: z.string().describe('Override node, group, or edge ID to remove'),
    },
    async ({ id }) => {
      const { removed } = await engine.removeOverride(parseMcpNodeReference(id));
      const liveSynced = await notifyDaemonRefresh();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, removed, liveCanvasUpdated: liveSynced }, null, 2),
          },
        ],
      };
    },
  );

  // =========================================================================
  // 3. LIVE CANVAS CONTROL TOOLS
  // =========================================================================

  server.tool(
    'focus_node',
    'Pan and zoom the user’s live SysGraph canvas directly onto a specific node (and optionally expand its internal modules/files in-place).',
    {
      nodeId: z.string().describe('Target node ID or sysgraph://node/<id>'),
      zoomTier: ZoomTierSchema.optional(),
      expandInPlace: z.boolean().optional(),
    },
    async ({ nodeId, zoomTier, expandInPlace }) => {
      const cleanId = parseMcpNodeReference(nodeId);
      const delivered = await dispatchDaemonFocus({
        nodeId: cleanId,
        zoomTier,
        expandInPlace,
        timestamp: Date.now(),
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                focusedNodeId: cleanId,
                deliveredToLiveCanvas: delivered,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'highlight_path',
    'Visually illuminate an architecture walkthrough or request/data flow on the user’s live SysGraph canvas with numbered step badges (replaces static Mermaid diagrams).',
    {
      title: z.string().describe('Walkthrough title displayed in the canvas banner'),
      summary: z.string().optional().describe('Short summary of the highlighted flow'),
      nodeIds: z.array(z.string()).min(1).describe('Ordered node IDs participating in the flow'),
      edgeIds: z.array(z.string()).default([]).describe('Optional specific edge IDs to highlight'),
      steps: z
        .array(
          z.object({
            nodeId: z.string(),
            label: z.string().optional(),
            description: z.string().optional(),
          }),
        )
        .default([])
        .describe('Ordered numbered callout steps shown as interactive pills on the canvas'),
    },
    async ({ title, summary, nodeIds, edgeIds, steps }) => {
      const cleanNodeIds = nodeIds.map(parseMcpNodeReference);
      const normalizedSteps =
        steps.length > 0
          ? steps.map((s) => ({ ...s, nodeId: parseMcpNodeReference(s.nodeId) }))
          : cleanNodeIds.map((id, idx) => ({ nodeId: id, label: `Step ${idx + 1}` }));

      // Automatically highlight direct edges connecting consecutive or participating nodes if edgeIds omitted
      let resolvedEdgeIds = edgeIds;
      if (resolvedEdgeIds.length === 0) {
        const graph = await engine.getGraph();
        const nodeSet = new Set(cleanNodeIds);
        resolvedEdgeIds = graph.edges
          .filter((e) => e.kind !== 'contains' && nodeSet.has(e.from) && nodeSet.has(e.to))
          .map((e) => e.id);
      }

      const highlight: ActiveHighlight = {
        id: crypto.randomUUID(),
        title,
        summary,
        nodeIds: cleanNodeIds,
        edgeIds: resolvedEdgeIds,
        steps: normalizedSteps,
        createdAt: new Date().toISOString(),
      };

      const delivered = await dispatchDaemonHighlight(highlight);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                highlightId: highlight.id,
                stepCount: normalizedSteps.length,
                deliveredToLiveCanvas: delivered,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'clear_highlights',
    'Clear any active path highlight walkthrough from the user’s live SysGraph canvas.',
    {},
    async () => {
      const delivered = await dispatchDaemonHighlight(null);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, deliveredToLiveCanvas: delivered }, null, 2),
          },
        ],
      };
    },
  );

  return server;
}

export async function runStdioMcpServer(rootPaths: string[]): Promise<void> {
  const engine = new SysGraphEngine({ rootPaths });
  const server = createSysGraphMcpServer({ engine, rootPaths });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

import { z } from 'zod';

/**
 * Semantic zoom tiers (Google-Maps LOD model):
 * 0 = Infrastructure, Deployment Targets, CI Pipelines, External APIs
 * 1 = Services (Workers, Containers, Apps, Daemons), Databases & Backing Stores
 * 2 = Semantic Domains / Workspace Packages / Directory Modules / Entrypoints
 * 3 = Individual Source Files
 */
export const ZoomTierSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
]);
export type ZoomTier = z.infer<typeof ZoomTierSchema>;

export const NodeKindSchema = z.enum([
  'deployment_target',
  'pipeline',
  'service',
  'database',
  'external_api',
  'group',
  'entrypoint',
  'file',
]);
export type NodeKind = z.infer<typeof NodeKindSchema>;

export const EdgeKindSchema = z.enum([
  'contains',
  'triggers',
  'deploys_to',
  'routes_to',
  'calls',
  'injects',
  'connects_to',
  'imports',
]);
export type EdgeKind = z.infer<typeof EdgeKindSchema>;

export const DiffStatusSchema = z.enum(['unchanged', 'added', 'modified', 'removed']);
export type DiffStatus = z.infer<typeof DiffStatusSchema>;

export const DiffModeSchema = z.enum(['off', 'working', 'branch']);
export type DiffMode = z.infer<typeof DiffModeSchema>;

export const SourceLocationSchema = z.object({
  filePath: z.string(),
  absPath: z.string().optional(),
  repoId: z.string().optional(),
  line: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});
export type SourceLocation = z.infer<typeof SourceLocationSchema>;

export const DiffCountsSchema = z.object({
  added: z.number().int().nonnegative().default(0),
  modified: z.number().int().nonnegative().default(0),
  removed: z.number().int().nonnegative().default(0),
});
export type DiffCounts = z.infer<typeof DiffCountsSchema>;

export const GraphNodeSchema = z.object({
  id: z.string().min(1),
  kind: NodeKindSchema,
  subkind: z.string().optional(),
  tier: ZoomTierSchema,
  label: z.string().min(1),
  summary: z.string().optional(),
  parentId: z.string().optional(),
  repoId: z.string().optional(),
  sourceLocation: SourceLocationSchema.optional(),
  tags: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
  source: z.enum(['parsed', 'config', 'merged']).default('parsed'),
  diffStatus: DiffStatusSchema.default('unchanged'),
  diffSummary: z.string().optional(),
  childDiffCounts: DiffCountsSchema.optional(),
});
export type GraphNode = z.infer<typeof GraphNodeSchema>;

export const GraphEdgeSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  kind: EdgeKindSchema,
  label: z.string().optional(),
  weight: z.number().int().positive().default(1),
  lifted: z.boolean().default(false),
  underlyingEdgeIds: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  source: z.enum(['parsed', 'config', 'merged']).default('parsed'),
  diffStatus: DiffStatusSchema.default('unchanged'),
  diffSummary: z.string().optional(),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export const WorkspaceRootSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
});
export type WorkspaceRoot = z.infer<typeof WorkspaceRootSchema>;

export const SystemGraphStatsSchema = z.object({
  totalNodes: z.number().int().nonnegative(),
  totalEdges: z.number().int().nonnegative(),
  scannedFiles: z.number().int().nonnegative().default(0),
  byKind: z.record(z.string(), z.number().int().nonnegative()).default({}),
  diffCounts: DiffCountsSchema,
});
export type SystemGraphStats = z.infer<typeof SystemGraphStatsSchema>;

export const SystemGraphSchema = z.object({
  version: z.literal(1).default(1),
  generatedAt: z.string(),
  systemName: z.string().optional(),
  systemDescription: z.string().optional(),
  workspaceRoots: z.array(WorkspaceRootSchema),
  diffMode: DiffModeSchema.default('working'),
  diffBaseRef: z.string().optional(),
  nodes: z.array(GraphNodeSchema),
  edges: z.array(GraphEdgeSchema),
  positions: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).default({}),
  stats: SystemGraphStatsSchema,
});
export type SystemGraph = z.infer<typeof SystemGraphSchema>;

export function defaultTierForKind(kind: NodeKind): ZoomTier {
  switch (kind) {
    case 'deployment_target':
    case 'pipeline':
    case 'external_api':
      return 0;
    case 'service':
    case 'database':
      return 1;
    case 'group':
    case 'entrypoint':
      return 2;
    case 'file':
      return 3;
  }
}

export function formatMcpNodeReference(node: GraphNode): string {
  const loc = node.sourceLocation?.filePath
    ? `${node.sourceLocation.filePath}${node.sourceLocation.line ? `:${node.sourceLocation.line}` : ''}`
    : undefined;
  const descriptor = [node.subkind ?? node.kind, loc].filter(Boolean).join(', ');
  return `[SysGraph Ref] sysgraph://node/${node.id} ("${node.label}"${descriptor ? ` — ${descriptor}` : ''}) — call get_node_details("${node.id}") via SysGraph MCP for full graph context.`;
}

export function parseMcpNodeReference(idOrUri: string): string {
  const trimmed = idOrUri.trim();
  const prefix = 'sysgraph://node/';
  if (trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length);
  }
  return trimmed;
}

import { z } from 'zod';
import { EdgeKindSchema, NodeKindSchema, ZoomTierSchema } from './graph.js';

export const ConfigNodeOverrideSchema = z.object({
  id: z.string().min(1),
  kind: NodeKindSchema.optional(),
  subkind: z.string().optional(),
  tier: ZoomTierSchema.optional(),
  label: z.string().optional(),
  summary: z.string().optional(),
  parentId: z.string().optional(),
  repoId: z.string().optional(),
  filePath: z.string().optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  hidden: z.boolean().optional(),
});
export type ConfigNodeOverride = z.infer<typeof ConfigNodeOverrideSchema>;

export const SemanticGroupConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  summary: z.string().optional(),
  parentId: z.string().optional(),
  repoId: z.string().optional(),
  members: z.array(z.string().min(1)).default([]),
  tags: z.array(z.string()).default([]),
});
export type SemanticGroupConfig = z.infer<typeof SemanticGroupConfigSchema>;

export const CustomEdgeConfigSchema = z.object({
  id: z.string().optional(),
  from: z.string().min(1),
  to: z.string().min(1),
  kind: EdgeKindSchema.default('calls'),
  label: z.string().optional(),
  summary: z.string().optional(),
});
export type CustomEdgeConfig = z.infer<typeof CustomEdgeConfigSchema>;

export const SysGraphConfigSchema = z.object({
  version: z.literal(1).default(1),
  system: z
    .object({
      name: z.string().optional(),
      description: z.string().optional(),
      repositories: z
        .array(
          z.object({
            id: z.string().min(1),
            path: z.string().min(1),
            label: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  ignore: z.array(z.string()).default([]),
  nodes: z.array(ConfigNodeOverrideSchema).default([]),
  groups: z.array(SemanticGroupConfigSchema).default([]),
  edges: z.array(CustomEdgeConfigSchema).default([]),
  positions: z
    .record(
      z.string(),
      z.object({
        x: z.number(),
        y: z.number(),
      }),
    )
    .default({}),
});
export type SysGraphConfig = z.infer<typeof SysGraphConfigSchema>;

export const EMPTY_SYSGRAPH_CONFIG: SysGraphConfig = {
  version: 1,
  ignore: [],
  nodes: [],
  groups: [],
  edges: [],
  positions: {},
};

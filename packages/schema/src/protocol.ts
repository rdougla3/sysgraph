import { z } from 'zod';
import { DiffModeSchema, SystemGraphSchema, ZoomTierSchema } from './graph.js';

export const HighlightStepSchema = z.object({
  nodeId: z.string().min(1),
  label: z.string().optional(),
  description: z.string().optional(),
});
export type HighlightStep = z.infer<typeof HighlightStepSchema>;

export const ActiveHighlightSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().optional(),
  nodeIds: z.array(z.string().min(1)),
  edgeIds: z.array(z.string()).default([]),
  steps: z.array(HighlightStepSchema).default([]),
  createdAt: z.string(),
});
export type ActiveHighlight = z.infer<typeof ActiveHighlightSchema>;

export const FocusCommandSchema = z.object({
  nodeId: z.string().min(1),
  zoomTier: ZoomTierSchema.optional(),
  expandInPlace: z.boolean().optional(),
  timestamp: z.number(),
});
export type FocusCommand = z.infer<typeof FocusCommandSchema>;

export const ServerToClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('graph_snapshot'),
    graph: SystemGraphSchema,
    highlight: ActiveHighlightSchema.nullable(),
  }),
  z.object({
    type: z.literal('highlight_update'),
    highlight: ActiveHighlightSchema.nullable(),
  }),
  z.object({
    type: z.literal('focus_command'),
    command: FocusCommandSchema,
  }),
  z.object({
    type: z.literal('error'),
    message: z.string(),
  }),
]);
export type ServerToClientMessage = z.infer<typeof ServerToClientMessageSchema>;

export const ClientToServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('set_diff_mode'),
    mode: DiffModeSchema,
    baseRef: z.string().optional(),
  }),
  z.object({
    type: z.literal('refresh'),
  }),
  z.object({
    type: z.literal('clear_highlights'),
  }),
  z.object({
    type: z.literal('save_position'),
    nodeId: z.string().min(1),
    x: z.number(),
    y: z.number(),
  }),
  z.object({
    type: z.literal('open_file'),
    filePath: z.string(),
    absPath: z.string().optional(),
    repoId: z.string().optional(),
    line: z.number().int().positive().optional(),
  }),
]);
export type ClientToServerMessage = z.infer<typeof ClientToServerMessageSchema>;

export const WebviewToHostMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('open_file'),
    filePath: z.string(),
    absPath: z.string().optional(),
    repoId: z.string().optional(),
    line: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('copy_clipboard'),
    text: z.string(),
    notification: z.string().optional(),
  }),
  z.object({
    type: z.literal('open_external'),
    url: z.string(),
  }),
]);
export type WebviewToHostMessage = z.infer<typeof WebviewToHostMessageSchema>;

export const HostToWebviewMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('reveal_file'),
    absPath: z.string(),
    filePath: z.string().optional(),
  }),
]);
export type HostToWebviewMessage = z.infer<typeof HostToWebviewMessageSchema>;

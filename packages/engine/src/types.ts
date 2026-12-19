import type { GraphEdge, GraphNode, WorkspaceRoot } from '@sysgraph/schema';

export interface VirtualFile {
  repoId: string;
  repoName: string;
  repoRoot: string;
  /** POSIX-normalized path relative to repoRoot, e.g. "apps/server/src/index.ts" */
  relPath: string;
  /** Absolute filesystem path */
  absPath: string;
  /** Optional pre-known content hash or git blob SHA for instant cache lookup */
  contentHash?: string;
  /** Lazy UTF-8 content loader */
  readText: () => Promise<string>;
}

export interface WranglerClassLink {
  repoId: string;
  serviceNodeId: string;
  bindingNodeId: string;
  className: string;
}

export interface ServiceEntrypointLink {
  repoId: string;
  serviceNodeId: string;
  relPath: string;
}

export interface ExtractionContext {
  roots: WorkspaceRoot[];
  files: VirtualFile[];
  filesByRepo: Map<string, VirtualFile[]>;
}

export interface ExtractionResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
  classLinks?: WranglerClassLink[];
  entrypointLinks?: ServiceEntrypointLink[];
  exportedClasses?: Map<string, string>; // key: `${repoId}:${className}` -> fileNodeId
  fileNodeByRelPath?: Map<string, string>; // key: `${repoId}:${relPath}` -> fileNodeId
}

export interface Extractor {
  name: string;
  extract(ctx: ExtractionContext): Promise<ExtractionResult>;
}

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

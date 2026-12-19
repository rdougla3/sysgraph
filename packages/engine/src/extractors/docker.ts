import path from 'node:path';
import YAML from 'yaml';
import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import {
  toPosixPath,
  type ExtractionContext,
  type ExtractionResult,
  type Extractor,
  type ServiceEntrypointLink,
} from '../types.js';

const COMPOSE_FILE_RE = /(?:^|\/)(?:docker-)?compose(?:\.[a-zA-Z0-9_-]+)?\.(?:yml|yaml)$/;
const DOCKERFILE_RE = /(?:^|\/)Dockerfile(?:\.[a-zA-Z0-9_-]+)?$/;

interface ComposeServiceRaw {
  image?: string;
  container_name?: string;
  build?: string | { context?: string; dockerfile?: string };
  ports?: Array<string | { published?: number | string; target?: number | string }>;
  depends_on?: string[] | Record<string, unknown>;
  networks?: string[] | Record<string, unknown>;
  volumes?: Array<string | { source?: string; target?: string }>;
  command?: string | string[];
}

interface ComposeFileRaw {
  name?: string;
  services?: Record<string, ComposeServiceRaw>;
}

const STORE_IMAGE_PATTERNS: Array<{ re: RegExp; subkind: string; labelSuffix: string }> = [
  { re: /\b(postgres|pgvector|postgis|timescale)/i, subkind: 'postgres', labelSuffix: 'PostgreSQL' },
  { re: /\b(redis|valkey|dragonfly)/i, subkind: 'redis', labelSuffix: 'Redis' },
  { re: /\b(mysql|mariadb)/i, subkind: 'mysql', labelSuffix: 'MySQL' },
  { re: /\b(mongo|mongodb)/i, subkind: 'mongodb', labelSuffix: 'MongoDB' },
  { re: /\b(minio|seaweedfs|garage)/i, subkind: 's3-storage', labelSuffix: 'Object Storage' },
  { re: /\b(rabbitmq|kafka|redpanda|nats)/i, subkind: 'message-queue', labelSuffix: 'Broker' },
  { re: /\b(qdrant|milvus|weaviate|chromadb)/i, subkind: 'vector-db', labelSuffix: 'Vector DB' },
];

export class DockerExtractor implements Extractor {
  readonly name = 'docker';

  async extract(ctx: ExtractionContext): Promise<ExtractionResult> {
    const nodes = new Map<string, GraphNode>();
    const edges = new Map<string, GraphEdge>();
    const entrypointLinks: ServiceEntrypointLink[] = [];

    const composeFiles = ctx.files.filter((f) => COMPOSE_FILE_RE.test(f.relPath));
    const dockerfiles = ctx.files.filter((f) => DOCKERFILE_RE.test(f.relPath));
    const referencedDockerfiles = new Set<string>();

    for (const file of composeFiles) {
      let parsed: ComposeFileRaw | null = null;
      try {
        parsed = YAML.parse(await file.readText()) as ComposeFileRaw;
      } catch {
        continue;
      }
      if (!parsed?.services || typeof parsed.services !== 'object') continue;

      const composeDir = path.posix.dirname(file.relPath);
      const baseFileName = path.posix.basename(file.relPath);
      const targetId = `deployment_target:docker:${file.repoId}:${baseFileName}`;

      nodes.set(
        targetId,
        GraphNodeSchema.parse({
          id: targetId,
          kind: 'deployment_target',
          subkind: 'docker-compose-stack',
          tier: 0,
          label: parsed.name
            ? `Docker Host (${parsed.name} — ${baseFileName})`
            : `Docker Host (${baseFileName})`,
          summary: `Container topology declared in ${file.relPath}`,
          repoId: file.repoId,
          sourceLocation: {
            filePath: file.relPath,
            absPath: file.absPath,
            repoId: file.repoId,
            line: 1,
          },
          tags: ['docker', 'compose', 'on-prem'],
        }),
      );

      const serviceIdMap = new Map<string, { id: string; kind: 'service' | 'database' }>();

      // Pass 1: register service & database nodes
      for (const [svcKey, svc] of Object.entries(parsed.services)) {
        if (!svc || typeof svc !== 'object') continue;
        const storeMatch = classifyStoreImage(svc.image, svcKey);
        const kind: 'service' | 'database' = storeMatch ? 'database' : 'service';
        const subkind = storeMatch ? storeMatch.subkind : 'docker-container';
        const nodeId = `${kind}:docker:${file.repoId}:${svcKey}`;
        serviceIdMap.set(svcKey, { id: nodeId, kind });

        const ports = normalizePorts(svc.ports);
        const networks = Array.isArray(svc.networks)
          ? svc.networks
          : svc.networks && typeof svc.networks === 'object'
            ? Object.keys(svc.networks)
            : [];

        const buildContext =
          typeof svc.build === 'string'
            ? svc.build
            : typeof svc.build === 'object'
              ? svc.build.context
              : undefined;
        const dockerfileName =
          typeof svc.build === 'object' && svc.build.dockerfile
            ? svc.build.dockerfile
            : buildContext
              ? 'Dockerfile'
              : undefined;

        if (buildContext && dockerfileName) {
          const resolvedDf = toPosixPath(
            path.posix.join(composeDir === '.' ? '' : composeDir, buildContext, dockerfileName),
          );
          referencedDockerfiles.add(`${file.repoId}:${resolvedDf}`);
        }

        // Detect bind-mounted code directory or command script inside the repo
        const linkedRepoPaths = detectRepoMountOrBuildPaths(composeDir, buildContext, svc.volumes);
        for (const rel of linkedRepoPaths) {
          entrypointLinks.push({
            repoId: file.repoId,
            serviceNodeId: nodeId,
            relPath: rel,
          });
        }

        const existing = nodes.get(nodeId);
        const composeList = Array.from(
          new Set([...((existing?.metadata?.composeFiles as string[]) ?? []), file.relPath]),
        );

        nodes.set(
          nodeId,
          GraphNodeSchema.parse({
            id: nodeId,
            kind,
            subkind,
            tier: 1,
            label: storeMatch ? `${svcKey} (${storeMatch.labelSuffix})` : svcKey,
            summary: [
              svc.image ? `Image: ${svc.image}` : buildContext ? `Build: ${buildContext}` : 'Container',
              ports.length > 0 ? `Ports: ${ports.join(', ')}` : null,
            ]
              .filter(Boolean)
              .join(' • '),
            repoId: file.repoId,
            sourceLocation: existing?.sourceLocation ?? {
              filePath: file.relPath,
              absPath: file.absPath,
              repoId: file.repoId,
            },
            tags: Array.from(
              new Set([
                ...(existing?.tags ?? []),
                'docker',
                subkind,
                ...networks.map((n) => `net:${n}`),
              ]),
            ),
            metadata: {
              ...(existing?.metadata ?? {}),
              image: svc.image ?? existing?.metadata?.image,
              containerName: svc.container_name ?? existing?.metadata?.containerName,
              ports: ports.length > 0 ? ports : (existing?.metadata?.ports ?? []),
              networks,
              composeFiles: composeList,
            },
          }),
        );

        addEdge(edges, {
          from: nodeId,
          to: targetId,
          kind: 'deploys_to',
          label: baseFileName,
        });
      }

      // Pass 2: depends_on edges
      for (const [svcKey, svc] of Object.entries(parsed.services)) {
        const fromInfo = serviceIdMap.get(svcKey);
        if (!fromInfo || !svc?.depends_on) continue;

        const deps = Array.isArray(svc.depends_on)
          ? svc.depends_on
          : Object.keys(svc.depends_on);

        for (const depName of deps) {
          const toInfo = serviceIdMap.get(depName);
          if (!toInfo) continue;
          addEdge(edges, {
            from: fromInfo.id,
            to: toInfo.id,
            kind: toInfo.kind === 'database' ? 'connects_to' : 'calls',
            label: 'depends_on',
          });
        }
      }
    }

    // Standalone Dockerfiles not already covered by a compose build
    for (const df of dockerfiles) {
      if (referencedDockerfiles.has(`${df.repoId}:${df.relPath}`)) continue;
      if (composeFiles.some((c) => c.repoId === df.repoId)) continue;

      const dir = path.posix.dirname(df.relPath);
      const label = dir === '.' ? `${df.repoName}-container` : `${path.posix.basename(dir)}-container`;
      const svcId = `service:docker:${df.repoId}:${label}`;
      nodes.set(
        svcId,
        GraphNodeSchema.parse({
          id: svcId,
          kind: 'service',
          subkind: 'docker-image',
          tier: 1,
          label,
          summary: `Container image built from ${df.relPath}`,
          repoId: df.repoId,
          sourceLocation: {
            filePath: df.relPath,
            absPath: df.absPath,
            repoId: df.repoId,
            line: 1,
          },
          tags: ['docker', 'dockerfile'],
        }),
      );
    }

    return {
      nodes: Array.from(nodes.values()),
      edges: Array.from(edges.values()),
      entrypointLinks,
    };
  }
}

function classifyStoreImage(
  image: string | undefined,
  serviceKey: string,
): { subkind: string; labelSuffix: string } | null {
  const probe = `${image ?? ''} ${serviceKey}`;
  for (const candidate of STORE_IMAGE_PATTERNS) {
    if (candidate.re.test(probe)) {
      return { subkind: candidate.subkind, labelSuffix: candidate.labelSuffix };
    }
  }
  return null;
}

function normalizePorts(
  ports: ComposeServiceRaw['ports'],
): string[] {
  if (!Array.isArray(ports)) return [];
  return ports
    .map((p) => {
      if (typeof p === 'string') return p;
      if (p && typeof p === 'object' && p.target) {
        return p.published ? `${p.published}:${p.target}` : String(p.target);
      }
      return '';
    })
    .filter(Boolean);
}

function detectRepoMountOrBuildPaths(
  composeDir: string,
  buildContext: string | undefined,
  volumes: ComposeServiceRaw['volumes'],
): string[] {
  const out: string[] = [];
  if (buildContext && buildContext !== '.') {
    out.push(toPosixPath(path.posix.join(composeDir === '.' ? '' : composeDir, buildContext)));
  }
  if (Array.isArray(volumes)) {
    for (const vol of volumes) {
      const src = typeof vol === 'string' ? vol.split(':')[0] : vol?.source;
      if (!src) continue;
      // Match either relative paths "./services/daemon" or host paths ending in "/services/<name>" or "/apps/<name>"
      if (src.startsWith('./') || src.startsWith('../')) {
        out.push(toPosixPath(path.posix.join(composeDir === '.' ? '' : composeDir, src)));
      } else {
        const match = src.match(/\/((?:services|apps|packages|tooling)\/[a-zA-Z0-9_/-]+)$/);
        if (match?.[1]) {
          out.push(toPosixPath(match[1]));
        }
      }
    }
  }
  return out;
}

function addEdge(
  edges: Map<string, GraphEdge>,
  input: { from: string; to: string; kind: GraphEdge['kind']; label?: string },
): void {
  const id = `edge:${input.from}->${input.to}:${input.kind}${input.label ? `:${input.label}` : ''}`;
  if (!edges.has(id)) {
    edges.set(id, GraphEdgeSchema.parse({ id, ...input }));
  }
}

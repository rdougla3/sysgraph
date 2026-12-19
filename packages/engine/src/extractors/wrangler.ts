import path from 'node:path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import {
  toPosixPath,
  type ExtractionContext,
  type ExtractionResult,
  type Extractor,
  type ServiceEntrypointLink,
  type WranglerClassLink,
} from '../types.js';

const WRANGLER_FILE_RE = /(?:^|\/)wrangler(?:\.[a-zA-Z0-9_-]+)?\.(toml|json|jsonc)$/;

interface WranglerRawConfig {
  name?: string;
  main?: string;
  compatibility_date?: string;
  routes?: Array<string | { pattern?: string; zone_name?: string; custom_domain?: boolean }>;
  triggers?: { crons?: string[] };
  assets?: { directory?: string; binding?: string };
  ai?: { binding?: string };
  d1_databases?: Array<{ binding?: string; database_name?: string; database_id?: string }>;
  kv_namespaces?: Array<{ binding?: string; id?: string; title?: string }>;
  r2_buckets?: Array<{ binding?: string; bucket_name?: string }>;
  hyperdrive?: Array<{ binding?: string; id?: string }>;
  durable_objects?: {
    bindings?: Array<{ name?: string; class_name?: string; script_name?: string }>;
  };
  migrations?: Array<{
    tag?: string;
    new_classes?: string[];
    new_sqlite_classes?: string[];
  }>;
  workflows?: Array<{
    name?: string;
    binding?: string;
    class_name?: string;
    script_name?: string;
  }>;
  queues?: {
    producers?: Array<{ binding?: string; queue?: string }>;
    consumers?: Array<{ queue?: string }>;
  };
  services?: Array<{ binding?: string; service?: string }>;
  ratelimits?: Array<{ name?: string; namespace_id?: string }>;
}

export class WranglerExtractor implements Extractor {
  readonly name = 'wrangler';

  async extract(ctx: ExtractionContext): Promise<ExtractionResult> {
    const nodes = new Map<string, GraphNode>();
    const edges = new Map<string, GraphEdge>();
    const classLinks: WranglerClassLink[] = [];
    const entrypointLinks: ServiceEntrypointLink[] = [];

    const wranglerFiles = ctx.files.filter((f) => WRANGLER_FILE_RE.test(f.relPath));
    if (wranglerFiles.length === 0) {
      return { nodes: [], edges: [] };
    }

    const cfTargetId = 'deployment_target:cloudflare';
    nodes.set(
      cfTargetId,
      GraphNodeSchema.parse({
        id: cfTargetId,
        kind: 'deployment_target',
        subkind: 'cloudflare-edge',
        tier: 0,
        label: 'Cloudflare Edge',
        summary: 'Cloudflare global edge network (Workers, Durable Objects, R2, D1, Hyperdrive)',
        tags: ['cloudflare', 'edge', 'serverless'],
      }),
    );

    for (const file of wranglerFiles) {
      let rawText: string;
      try {
        rawText = await file.readText();
      } catch {
        continue;
      }

      const cfg = parseWranglerContent(file.relPath, rawText);
      if (!cfg) continue;

      const configDir = path.posix.dirname(file.relPath);
      const fallbackName = `${file.repoName}-${path.posix.basename(file.relPath).replace(/\.(toml|jsonc?)$/, '')}`;
      const workerName = cfg.name || fallbackName;
      const workerId = `service:cf-worker:${workerName}`;

      const sqliteClasses = new Set<string>();
      for (const mig of cfg.migrations ?? []) {
        for (const cls of mig.new_sqlite_classes ?? []) {
          sqliteClasses.add(cls);
        }
      }

      const mainRelPath = cfg.main
        ? toPosixPath(configDir === '.' ? cfg.main : path.posix.join(configDir, cfg.main))
        : undefined;

      nodes.set(
        workerId,
        GraphNodeSchema.parse({
          id: workerId,
          kind: 'service',
          subkind: 'cloudflare-worker',
          tier: 1,
          label: workerName,
          summary: `Cloudflare Worker (${file.relPath}${cfg.main ? ` → ${cfg.main}` : ''})`,
          repoId: file.repoId,
          sourceLocation: {
            filePath: file.relPath,
            absPath: file.absPath,
            repoId: file.repoId,
            line: 1,
          },
          tags: ['cloudflare', 'worker'],
          metadata: {
            configFile: file.relPath,
            main: mainRelPath,
            compatibilityDate: cfg.compatibility_date,
            assetsDirectory: cfg.assets?.directory,
            crons: cfg.triggers?.crons ?? [],
          },
        }),
      );

      addEdge(edges, {
        from: workerId,
        to: cfTargetId,
        kind: 'deploys_to',
        label: 'wrangler deploy',
      });

      if (mainRelPath) {
        entrypointLinks.push({
          repoId: file.repoId,
          serviceNodeId: workerId,
          relPath: mainRelPath,
        });
      }

      // Routes / Custom Domains
      for (const route of cfg.routes ?? []) {
        const pattern = typeof route === 'string' ? route : route.pattern;
        if (!pattern) continue;
        const routeId = `entrypoint:route:${pattern}`;
        nodes.set(
          routeId,
          GraphNodeSchema.parse({
            id: routeId,
            kind: 'entrypoint',
            subkind: 'http-route',
            tier: 0,
            label: pattern,
            summary:
              typeof route === 'object' && route.zone_name
                ? `Cloudflare Zone Route (${route.zone_name})`
                : 'Cloudflare Worker HTTP Route',
            repoId: file.repoId,
            sourceLocation: { filePath: file.relPath, absPath: file.absPath, repoId: file.repoId },
            tags: ['route', 'cloudflare'],
          }),
        );
        addEdge(edges, {
          from: routeId,
          to: workerId,
          kind: 'routes_to',
          label: 'HTTP route',
        });
      }

      // Cron Triggers
      if (cfg.triggers?.crons && cfg.triggers.crons.length > 0) {
        const cronId = `entrypoint:cron:${workerName}`;
        nodes.set(
          cronId,
          GraphNodeSchema.parse({
            id: cronId,
            kind: 'entrypoint',
            subkind: 'cron-trigger',
            tier: 2,
            parentId: workerId,
            label: `Cron (${cfg.triggers.crons.join(', ')})`,
            summary: `Scheduled Worker cron trigger`,
            repoId: file.repoId,
            sourceLocation: { filePath: file.relPath, absPath: file.absPath, repoId: file.repoId },
            tags: ['cron', 'trigger'],
          }),
        );
        addEdge(edges, { from: workerId, to: cronId, kind: 'contains' });
        addEdge(edges, { from: cronId, to: workerId, kind: 'triggers', label: 'scheduled()' });
      }

      // Durable Objects
      for (const doBinding of cfg.durable_objects?.bindings ?? []) {
        const className = doBinding.class_name || doBinding.name;
        if (!className) continue;
        const isSqlite = sqliteClasses.has(className);
        const doId = `service:do:${doBinding.script_name ?? workerName}:${className}`;
        nodes.set(
          doId,
          GraphNodeSchema.parse({
            id: doId,
            kind: isSqlite ? 'database' : 'service',
            subkind: isSqlite ? 'durable-object-sqlite' : 'durable-object',
            tier: 1,
            label: `${className} (DO)`,
            summary: `${isSqlite ? 'SQLite-backed ' : ''}Cloudflare Durable Object bound as env.${doBinding.name ?? className}`,
            repoId: file.repoId,
            sourceLocation: { filePath: file.relPath, absPath: file.absPath, repoId: file.repoId },
            tags: ['cloudflare', 'durable-object', ...(isSqlite ? ['sqlite', 'stateful'] : [])],
            metadata: {
              binding: doBinding.name,
              className,
              sqliteBacked: isSqlite,
            },
          }),
        );
        addEdge(edges, {
          from: workerId,
          to: doId,
          kind: isSqlite ? 'connects_to' : 'calls',
          label: `env.${doBinding.name ?? className}`,
        });
        classLinks.push({
          repoId: file.repoId,
          serviceNodeId: workerId,
          bindingNodeId: doId,
          className,
        });
      }

      // Cloudflare Workflows
      for (const wf of cfg.workflows ?? []) {
        const wfName = wf.name || wf.class_name || wf.binding;
        if (!wfName) continue;
        const wfId = `service:cf-workflow:${wfName}`;
        nodes.set(
          wfId,
          GraphNodeSchema.parse({
            id: wfId,
            kind: 'service',
            subkind: 'cloudflare-workflow',
            tier: 1,
            label: `${wfName} (Workflow)`,
            summary: `Cloudflare durable Workflow (${wf.class_name ?? wfName})`,
            repoId: file.repoId,
            sourceLocation: { filePath: file.relPath, absPath: file.absPath, repoId: file.repoId },
            tags: ['cloudflare', 'workflow'],
            metadata: { binding: wf.binding, className: wf.class_name },
          }),
        );
        addEdge(edges, {
          from: workerId,
          to: wfId,
          kind: 'calls',
          label: wf.binding ? `env.${wf.binding}` : 'workflow',
        });
        if (wf.class_name) {
          classLinks.push({
            repoId: file.repoId,
            serviceNodeId: workerId,
            bindingNodeId: wfId,
            className: wf.class_name,
          });
        }
      }

      // D1 Databases
      for (const d1 of cfg.d1_databases ?? []) {
        const dbName = d1.database_name || d1.binding || 'd1';
        const d1Id = `database:d1:${dbName}`;
        nodes.set(
          d1Id,
          GraphNodeSchema.parse({
            id: d1Id,
            kind: 'database',
            subkind: 'cloudflare-d1',
            tier: 1,
            label: `${dbName} (D1)`,
            summary: `Cloudflare D1 SQLite Database`,
            repoId: file.repoId,
            sourceLocation: { filePath: file.relPath, absPath: file.absPath, repoId: file.repoId },
            tags: ['cloudflare', 'd1', 'sqlite'],
          }),
        );
        addEdge(edges, {
          from: workerId,
          to: d1Id,
          kind: 'connects_to',
          label: d1.binding ? `env.${d1.binding}` : 'D1',
        });
      }

      // KV Namespaces
      for (const kv of cfg.kv_namespaces ?? []) {
        const kvLabel = kv.title || kv.binding || 'KV';
        const kvId = `database:kv:${workerName}:${kvLabel}`;
        nodes.set(
          kvId,
          GraphNodeSchema.parse({
            id: kvId,
            kind: 'database',
            subkind: 'cloudflare-kv',
            tier: 1,
            label: `${kvLabel} (KV)`,
            summary: `Cloudflare Workers KV Namespace`,
            repoId: file.repoId,
            sourceLocation: { filePath: file.relPath, absPath: file.absPath, repoId: file.repoId },
            tags: ['cloudflare', 'kv'],
          }),
        );
        addEdge(edges, {
          from: workerId,
          to: kvId,
          kind: 'connects_to',
          label: kv.binding ? `env.${kv.binding}` : 'KV',
        });
      }

      // R2 Buckets
      for (const r2 of cfg.r2_buckets ?? []) {
        const bucketName = r2.bucket_name || r2.binding || 'r2-bucket';
        const r2Id = `database:r2:${bucketName}`;
        nodes.set(
          r2Id,
          GraphNodeSchema.parse({
            id: r2Id,
            kind: 'database',
            subkind: 'cloudflare-r2',
            tier: 1,
            label: `${bucketName} (R2)`,
            summary: `Cloudflare R2 Object Storage Bucket`,
            repoId: file.repoId,
            sourceLocation: { filePath: file.relPath, absPath: file.absPath, repoId: file.repoId },
            tags: ['cloudflare', 'r2', 'object-storage'],
          }),
        );
        addEdge(edges, {
          from: workerId,
          to: r2Id,
          kind: 'connects_to',
          label: r2.binding ? `env.${r2.binding}` : 'R2',
        });
      }

      // Hyperdrive (Postgres connection accelerator)
      for (const hd of cfg.hyperdrive ?? []) {
        const hdName = hd.binding || 'HYPERDRIVE';
        const hdId = `database:hyperdrive:${workerName}:${hdName}`;
        nodes.set(
          hdId,
          GraphNodeSchema.parse({
            id: hdId,
            kind: 'database',
            subkind: 'hyperdrive-postgres',
            tier: 1,
            label: `${hdName} (Hyperdrive Postgres)`,
            summary: 'Cloudflare Hyperdrive pooled PostgreSQL connection',
            repoId: file.repoId,
            sourceLocation: { filePath: file.relPath, absPath: file.absPath, repoId: file.repoId },
            tags: ['cloudflare', 'hyperdrive', 'postgres'],
          }),
        );
        addEdge(edges, {
          from: workerId,
          to: hdId,
          kind: 'connects_to',
          label: `env.${hdName}`,
        });
      }

      // Queues
      for (const prod of cfg.queues?.producers ?? []) {
        if (!prod.queue) continue;
        const qId = `database:cf-queue:${prod.queue}`;
        ensureQueueNode(nodes, qId, prod.queue, file.repoId, file.relPath, file.absPath);
        addEdge(edges, {
          from: workerId,
          to: qId,
          kind: 'connects_to',
          label: prod.binding ? `produce (env.${prod.binding})` : 'produce',
        });
      }
      for (const cons of cfg.queues?.consumers ?? []) {
        if (!cons.queue) continue;
        const qId = `database:cf-queue:${cons.queue}`;
        ensureQueueNode(nodes, qId, cons.queue, file.repoId, file.relPath, file.absPath);
        addEdge(edges, {
          from: qId,
          to: workerId,
          kind: 'triggers',
          label: 'queue consumer',
        });
      }

      // Workers AI
      if (cfg.ai?.binding) {
        const aiId = 'external_api:cloudflare-workers-ai';
        nodes.set(
          aiId,
          GraphNodeSchema.parse({
            id: aiId,
            kind: 'external_api',
            subkind: 'workers-ai',
            tier: 0,
            label: 'Cloudflare Workers AI',
            summary: 'Serverless GPU inference via Cloudflare Workers AI binding',
            tags: ['cloudflare', 'ai', 'llm'],
          }),
        );
        addEdge(edges, {
          from: workerId,
          to: aiId,
          kind: 'calls',
          label: `env.${cfg.ai.binding}`,
        });
      }

      // Worker-to-Worker Service Bindings
      for (const svc of cfg.services ?? []) {
        if (!svc.service) continue;
        const targetWorkerId = `service:cf-worker:${svc.service}`;
        addEdge(edges, {
          from: workerId,
          to: targetWorkerId,
          kind: 'calls',
          label: svc.binding ? `env.${svc.binding}` : 'service binding',
        });
      }
    }

    return {
      nodes: Array.from(nodes.values()),
      edges: Array.from(edges.values()),
      classLinks,
      entrypointLinks,
    };
  }
}

function parseWranglerContent(relPath: string, raw: string): WranglerRawConfig | null {
  try {
    if (relPath.endsWith('.toml')) {
      return parseToml(raw) as unknown as WranglerRawConfig;
    }
    const errors: ParseError[] = [];
    const parsed = parseJsonc(raw, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    });
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as WranglerRawConfig;
  } catch {
    return null;
  }
}

function ensureQueueNode(
  nodes: Map<string, GraphNode>,
  qId: string,
  queueName: string,
  repoId: string,
  filePath: string,
  absPath: string,
): void {
  if (nodes.has(qId)) return;
  nodes.set(
    qId,
    GraphNodeSchema.parse({
      id: qId,
      kind: 'database',
      subkind: 'cloudflare-queue',
      tier: 1,
      label: `${queueName} (Queue)`,
      summary: 'Cloudflare Queue message broker',
      repoId,
      sourceLocation: { filePath, absPath, repoId },
      tags: ['cloudflare', 'queue'],
    }),
  );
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

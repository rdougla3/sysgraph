import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import type { ExtractionContext, ExtractionResult, Extractor } from '../types.js';

const ENV_FILE_RE = /(?:^|\/)(?:\.env(?:\.[a-zA-Z0-9_-]+)?|\.dev\.vars(?:\.[a-zA-Z0-9_-]+)?)$/;
const SQL_MIGRATION_RE = /(?:^|\/)(?:migrations|drizzle|prisma\/migrations)\/[^/]+\.sql$/i;
const PRISMA_SCHEMA_RE = /(?:^|\/)prisma\/schema\.prisma$/;
const DRIZZLE_CONFIG_RE = /(?:^|\/)drizzle\.config\.(?:ts|js|mjs|cjs)$/;

const POSTGRES_DRIVERS = new Set([
  'pg',
  'postgres',
  '@neondatabase/serverless',
  'drizzle-orm',
  '@prisma/client',
  'psycopg',
  'psycopg2',
  'psycopg2-binary',
  'asyncpg',
  'sqlalchemy',
]);

export interface SanitizedConnectionEndpoint {
  envKey: string;
  scheme: string;
  host: string;
  port?: string;
  database?: string;
  subkind: 'postgres' | 'redis' | 'mysql' | 'mongodb' | 's3-storage' | 'external-url';
}

/**
 * Strictly redacts usernames, passwords, query tokens, and raw secret strings.
 * Only parses structural URL target metadata for known database/broker schemes.
 */
export function extractSanitizedEndpointsFromEnvText(raw: string): SanitizedConnectionEndpoint[] {
  const endpoints: SanitizedConnectionEndpoint[] = [];
  const lines = raw.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;

    const envKey = line.slice(0, eqIdx).trim().replace(/^export\s+/, '');
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).trim();
    }
    if (!val || !val.includes('://')) continue;

    const schemeMatch = val.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    if (!schemeMatch?.[1]) continue;
    const scheme = schemeMatch[1].toLowerCase();

    let subkind: SanitizedConnectionEndpoint['subkind'] | null = null;
    if (scheme === 'postgres' || scheme === 'postgresql') subkind = 'postgres';
    else if (scheme === 'redis' || scheme === 'rediss') subkind = 'redis';
    else if (scheme === 'mysql' || scheme === 'mariadb') subkind = 'mysql';
    else if (scheme === 'mongodb' || scheme === 'mongodb+srv') subkind = 'mongodb';
    else if (scheme === 's3') subkind = 's3-storage';

    if (!subkind) continue;

    try {
      const parsed = new URL(val);
      // Immediately discard username, password, and search params
      const host = parsed.hostname || 'localhost';
      const port = parsed.port || undefined;
      const dbName = parsed.pathname.replace(/^\/+/, '').split('/')[0] || undefined;

      endpoints.push({
        envKey,
        scheme,
        host,
        port,
        database: dbName,
        subkind,
      });
    } catch {
      // Ignore malformed/interpolated URLs without leaking raw text
    }
  }

  return endpoints;
}

export class PostgresAndEnvExtractor implements Extractor {
  readonly name = 'postgres-env';

  async extract(ctx: ExtractionContext): Promise<ExtractionResult> {
    const nodes = new Map<string, GraphNode>();
    const edges = new Map<string, GraphEdge>();

    for (const root of ctx.roots) {
      const repoFiles = ctx.filesByRepo.get(root.id) ?? [];
      const envFiles = repoFiles.filter((f) => ENV_FILE_RE.test(f.relPath));
      const migrationFiles = repoFiles.filter((f) => SQL_MIGRATION_RE.test(f.relPath));
      const prismaSchema = repoFiles.find((f) => PRISMA_SCHEMA_RE.test(f.relPath));
      const drizzleConfig = repoFiles.find((f) => DRIZZLE_CONFIG_RE.test(f.relPath));

      let usesPostgresDriver = false;
      const pkgJsonFiles = repoFiles.filter(
        (f) => f.relPath === 'package.json' || /^(?:apps|packages|services)\/[^/]+\/package\.json$/.test(f.relPath),
      );
      for (const pf of pkgJsonFiles) {
        try {
          const pkg = JSON.parse(await pf.readText()) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
          };
          const depNames = [
            ...Object.keys(pkg.dependencies ?? {}),
            ...Object.keys(pkg.devDependencies ?? {}),
          ];
          if (depNames.some((d) => POSTGRES_DRIVERS.has(d))) {
            usesPostgresDriver = true;
          }
        } catch {
          // Ignore malformed package.json
        }
      }

      const pyProject = repoFiles.find((f) => f.relPath === 'pyproject.toml');
      if (pyProject) {
        try {
          const pyRaw = await pyProject.readText();
          if (/\b(psycopg|psycopg2|asyncpg|sqlalchemy|pgvector)\b/i.test(pyRaw)) {
            usesPostgresDriver = true;
          }
        } catch {
          // Ignore read errors
        }
      }

      const discoveredEndpoints: Array<SanitizedConnectionEndpoint & { sourceFile: string }> = [];
      for (const ef of envFiles) {
        try {
          const endpoints = extractSanitizedEndpointsFromEnvText(await ef.readText());
          for (const ep of endpoints) {
            discoveredEndpoints.push({ ...ep, sourceFile: ef.relPath });
          }
        } catch {
          // Ignore unreadable env files
        }
      }

      // Emit sanitized env-discovered store nodes (deduplicated by subkind + host + db)
      for (const ep of discoveredEndpoints) {
        const keySlug = `${ep.subkind}:${ep.host}${ep.database ? `:${ep.database}` : ''}`;
        const nodeId = `database:env:${root.id}:${keySlug}`;
        if (!nodes.has(nodeId)) {
          const redactedTarget = `${ep.scheme}://***@${ep.host}${ep.port ? `:${ep.port}` : ''}${ep.database ? `/${ep.database}` : ''}`;
          nodes.set(
            nodeId,
            GraphNodeSchema.parse({
              id: nodeId,
              kind: 'database',
              subkind: ep.subkind,
              tier: 1,
              label: ep.database
                ? `${ep.database} (${ep.subkind.toUpperCase()} @ ${ep.host})`
                : `${ep.subkind.toUpperCase()} (${ep.host})`,
              summary: `Configured via ${ep.envKey} (${redactedTarget})`,
              repoId: root.id,
              sourceLocation: {
                filePath: ep.sourceFile,
                repoId: root.id,
              },
              tags: [ep.subkind, 'env-configured'],
              metadata: {
                envKey: ep.envKey,
                host: ep.host,
                port: ep.port,
                database: ep.database,
                redactedTarget,
                migrationCount: ep.subkind === 'postgres' ? migrationFiles.length : undefined,
              },
            }),
          );
        }
      }

      // If no explicit env Postgres URL was parsed, but repo clearly has SQL migrations / Drizzle / Prisma / PG drivers
      const hasEnvPostgres = discoveredEndpoints.some((e) => e.subkind === 'postgres');
      if (
        !hasEnvPostgres &&
        (migrationFiles.length > 0 || prismaSchema || drizzleConfig || usesPostgresDriver)
      ) {
        const anchorFile = drizzleConfig ?? prismaSchema ?? migrationFiles[0] ?? pkgJsonFiles[0];
        const nodeId = `database:inferred-postgres:${root.id}`;
        nodes.set(
          nodeId,
          GraphNodeSchema.parse({
            id: nodeId,
            kind: 'database',
            subkind: 'postgres',
            tier: 1,
            label: `${root.name} PostgreSQL`,
            summary: [
              migrationFiles.length > 0 ? `${migrationFiles.length} SQL migration(s)` : null,
              drizzleConfig ? 'Drizzle ORM' : prismaSchema ? 'Prisma ORM' : 'PostgreSQL driver',
            ]
              .filter(Boolean)
              .join(' • '),
            repoId: root.id,
            sourceLocation: anchorFile
              ? { filePath: anchorFile.relPath, absPath: anchorFile.absPath, repoId: root.id }
              : undefined,
            tags: ['postgres', 'orm-schema'],
            metadata: {
              inferredFromSchema: true,
              migrationCount: migrationFiles.length,
            },
          }),
        );
      }
    }

    return {
      nodes: Array.from(nodes.values()),
      edges: Array.from(edges.values()),
    };
  }
}

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { extractSanitizedEndpointsFromEnvText } from '../src/extractors/postgres-env.js';
import { SysGraphEngine } from '../src/workspace/engine.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('@sysgraph/engine extractors, edge lifting & git differ', () => {
  it('strictly redacts credentials when extracting Postgres & Redis endpoints from .env files', () => {
    const rawEnv = `
      # Secret credentials that must NEVER appear in output
      OPENAI_API_KEY=sk-super-secret-do-not-leak
      DATABASE_URL="postgresql://admin:s3cr3tP@ssw0rd@db.onprem.internal:5432/prod_app?sslmode=require"
      REDIS_URL=redis://:redisSecretToken@cache.onprem.internal:6379/0
    `;
    const endpoints = extractSanitizedEndpointsFromEnvText(rawEnv);
    expect(endpoints).toHaveLength(2);
    const serialized = JSON.stringify(endpoints);
    expect(serialized).not.toContain('s3cr3t');
    expect(serialized).not.toContain('admin');
    expect(serialized).not.toContain('redisSecretToken');
    expect(serialized).not.toContain('sk-super-secret');

    expect(endpoints[0]).toMatchObject({
      envKey: 'DATABASE_URL',
      subkind: 'postgres',
      host: 'db.onprem.internal',
      port: '5432',
      database: 'prod_app',
    });
    expect(endpoints[1]).toMatchObject({
      envKey: 'REDIS_URL',
      subkind: 'redis',
      host: 'cache.onprem.internal',
      port: '6379',
    });
  });

  it('extracts Wrangler (.jsonc), Docker Compose, GH Actions, TS/Python ASTs, lifted edges, and Git diffs', async () => {
    const repoDir = await makeTempDir('sysgraph-full-test-');

    await fs.mkdir(path.join(repoDir, '.github/workflows'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'src/auth'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'src/db'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'worker_py/core'), { recursive: true });

    // wrangler.jsonc with comments + trailing commas + SQLite Durable Object
    await fs.writeFile(
      path.join(repoDir, 'wrangler.jsonc'),
      `{
        // Worker config with comments & trailing comma
        "name": "edge-gateway",
        "main": "src/auth/handler.ts",
        "routes": [{ "pattern": "api.example.com/*", "zone_name": "example.com" }],
        "durable_objects": {
          "bindings": [{ "name": "SESSION_GUARD", "class_name": "SessionGuard" },]
        },
        "migrations": [{ "tag": "v1", "new_sqlite_classes": ["SessionGuard"] }],
        "r2_buckets": [{ "binding": "UPLOADS", "bucket_name": "user-uploads" },],
      }`,
    );

    // compose.stack.yaml with Postgres + Redis + Python daemon
    await fs.writeFile(
      path.join(repoDir, 'compose.stack.yaml'),
      `services:
  onprem-postgres:
    image: postgres:17-alpine
  onprem-daemon:
    image: local/daemon:latest
    depends_on:
      onprem-postgres:
        condition: service_healthy
`,
    );

    // GitHub Actions CI + CD chained via workflow_run
    await fs.writeFile(
      path.join(repoDir, '.github/workflows/ci.yml'),
      `name: CI
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`,
    );
    await fs.writeFile(
      path.join(repoDir, '.github/workflows/deploy.yml'),
      `name: Production Deploy
on:
  workflow_run:
    workflows: [CI]
    types: [completed]
jobs:
  ship:
    runs-on: ubuntu-latest
    steps:
      - uses: cloudflare/wrangler-action@v3
`,
    );

    // TypeScript files with cross-module import + Durable Object class
    await fs.writeFile(
      path.join(repoDir, 'src/db/client.ts'),
      `export class SessionGuard {}
export function queryUser(id: string) { return id; }
`,
    );
    await fs.writeFile(
      path.join(repoDir, 'src/auth/handler.ts'),
      `import { queryUser } from '../db/client.js';
export default {
  async fetch() { return new Response(queryUser('1')); }
};
`,
    );

    // Python files
    await fs.writeFile(
      path.join(repoDir, 'worker_py/core/models.py'),
      `class JobRecord:\n    pass\n`,
    );
    await fs.writeFile(
      path.join(repoDir, 'worker_py/runner.py'),
      `from .core.models import JobRecord\nif __name__ == "__main__":\n    print(JobRecord)\n`,
    );

    // Initialize Git repository and create initial commit
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'Initial architecture'], { cwd: repoDir });

    const engine = new SysGraphEngine({ rootPaths: [repoDir], initialDiffMode: 'working' });
    const initialGraph = await engine.getGraph(true);

    // Verify key nodes & links
    const nodeIds = new Set(initialGraph.nodes.map((n) => n.id));
    expect(nodeIds.has('deployment_target:cloudflare')).toBe(true);
    expect(nodeIds.has('service:cf-worker:edge-gateway')).toBe(true);
    expect(nodeIds.has('service:do:edge-gateway:SessionGuard')).toBe(true);
    expect(nodeIds.has('database:r2:user-uploads')).toBe(true);

    // Verify workflow_run trigger edge CI -> Production Deploy, and deploy -> edge-gateway
    expect(
      initialGraph.edges.some(
        (e) =>
          e.from.endsWith(':ci') && e.to.endsWith(':deploy') && e.kind === 'triggers',
      ),
    ).toBe(true);
    expect(
      initialGraph.edges.some(
        (e) =>
          e.from.endsWith(':deploy') &&
          e.to === 'service:cf-worker:edge-gateway' &&
          e.kind === 'deploys_to',
      ),
    ).toBe(true);

    // Verify Durable Object SessionGuard links directly to src/db/client.ts!
    expect(
      initialGraph.edges.some(
        (e) =>
          e.from === 'service:do:edge-gateway:SessionGuard' &&
          e.to.endsWith(':src/db/client.ts') &&
          e.kind === 'calls',
      ),
    ).toBe(true);

    // Verify lifted Tier 2 module edge (src/auth -> src/db) AND Python import edge
    expect(
      initialGraph.edges.some(
        (e) =>
          e.lifted &&
          e.kind === 'imports' &&
          e.from.endsWith(':src/auth') &&
          e.to.endsWith(':src/db'),
      ),
    ).toBe(true);
    expect(
      initialGraph.edges.some(
        (e) =>
          e.kind === 'imports' &&
          e.from.endsWith(':worker_py/runner.py') &&
          e.to.endsWith(':worker_py/core/models.py'),
      ),
    ).toBe(true);

    // Clean working tree -> 0 diff counts
    expect(initialGraph.stats.diffCounts).toEqual({ added: 0, modified: 0, removed: 0 });

    // Now simulate an AI agent adding a new Billing module and modifying auth/handler.ts!
    await fs.mkdir(path.join(repoDir, 'src/billing'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'src/billing/invoice.ts'),
      `import { queryUser } from '../db/client.js';\nexport const bill = (id: string) => queryUser(id);\n`,
    );
    await fs.writeFile(
      path.join(repoDir, 'src/auth/handler.ts'),
      `import { bill } from '../billing/invoice.js';\nexport default { async fetch() { return new Response(bill('1')); } };\n`,
    );

    const diffGraph = await engine.rebuild();
    expect(diffGraph.stats.diffCounts.added).toBeGreaterThanOrEqual(2); // src/billing group + invoice.ts
    expect(diffGraph.stats.diffCounts.modified).toBeGreaterThanOrEqual(1); // handler.ts + rolled-up parents

    // Removed edge auth/handler.ts -> db/client.ts should show up as 'removed', new edge -> billing/invoice.ts as 'added'
    expect(
      diffGraph.edges.some(
        (e) =>
          e.diffStatus === 'added' &&
          e.from.endsWith(':src/auth/handler.ts') &&
          e.to.endsWith(':src/billing/invoice.ts'),
      ),
    ).toBe(true);
    expect(
      diffGraph.edges.some(
        (e) =>
          e.diffStatus === 'removed' &&
          e.from.endsWith(':src/auth/handler.ts') &&
          e.to.endsWith(':src/db/client.ts'),
      ),
    ).toBe(true);

    // Test .sysgraph.yaml semantic group override
    const regrouped = await engine.upsertSemanticGroup({
      id: 'group:identity-and-billing',
      label: 'Identity & Billing Domain',
      summary: 'Unified user auth and billing flows',
      members: ['src/auth/**', 'src/billing/**'],
      tags: ['domain'],
    });
    expect(regrouped.nodes.some((n) => n.id === 'group:identity-and-billing')).toBe(true);
  });

  it('parses real workspace repositories (sysgraph, cf_ai_research_verifier, research-agent1, reactive-apply) cleanly', async () => {
    const targets = [
      path.resolve(import.meta.dirname, '../../..'),
      '/home/dougl/sandbox/cf_ai_research_verifier',
      '/home/dougl/sandbox/research-agent1',
      '/home/dougl/Git/reactive-apply',
    ];
    for (const target of targets) {
      const exists = await fs
        .access(target)
        .then(() => true)
        .catch(() => false);
      if (!exists) continue;

      const engine = new SysGraphEngine({ rootPaths: [target], initialDiffMode: 'off' });
      const graph = await engine.getGraph(true);
      expect(graph.nodes.length).toBeGreaterThan(5);
      expect(graph.edges.length).toBeGreaterThan(3);
    }
  });
});

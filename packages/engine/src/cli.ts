#!/usr/bin/env node
import path from 'node:path';
import type { DiffMode } from '@sysgraph/schema';
import { runStdioMcpServer } from './mcp/mcp-server.js';
import { SysGraphDaemon } from './server/daemon.js';
import {
  findActiveDaemon,
  findMostRecentActiveDaemon,
} from './server/daemon-registry.js';
import { SysGraphEngine } from './workspace/engine.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const subcommand = args[0] ?? 'serve';

  if (subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    printHelp();
    return;
  }

  const { positional, flags } = parseFlags(args.slice(1));
  let rootPaths =
    positional.length > 0 ? positional.map((p) => path.resolve(p)) : [process.cwd()];

  switch (subcommand) {
    case 'mcp': {
      if (positional.length === 0) {
        const cwdDaemon = await findActiveDaemon([process.cwd()]);
        const recentDaemon = cwdDaemon ?? (await findMostRecentActiveDaemon());
        if (recentDaemon && recentDaemon.rootPaths.length > 0) {
          rootPaths = recentDaemon.rootPaths;
        }
      }
      await runStdioMcpServer(rootPaths);
      return;
    }

    case 'serve': {
      const port = flags.port ? Number.parseInt(flags.port, 10) : 0;
      const daemon = new SysGraphDaemon({
        rootPaths,
        port: Number.isFinite(port) ? port : 0,
        uiDistDir: flags['ui-dir'],
        watchFiles: flags['no-watch'] !== 'true',
      });
      const info = await daemon.start();
      process.stdout.write(
        [
          `SysGraph daemon listening on 127.0.0.1:${info.port}`,
          `Workspace roots: ${rootPaths.join(', ')}`,
          `Canvas URL:      ${info.url}`,
          `WebSocket URL:   ${info.wsUrl}`,
          '',
        ].join('\n'),
      );

      const shutdown = async () => {
        await daemon.stop();
        process.exit(0);
      };
      process.on('SIGINT', () => void shutdown());
      process.on('SIGTERM', () => void shutdown());
      return;
    }

    case 'dump': {
      const diffMode = (flags.diff as DiffMode | undefined) ?? 'working';
      const maxTierRaw = flags.tier ? Number.parseInt(flags.tier, 10) : 3;
      const engine = new SysGraphEngine({
        rootPaths,
        initialDiffMode: diffMode,
        initialDiffBaseRef: flags.base,
      });
      if (maxTierRaw <= 2) {
        const overview = await engine.getSystemOverview(maxTierRaw as 0 | 1 | 2);
        process.stdout.write(`${JSON.stringify(overview, null, 2)}\n`);
      } else {
        const graph = await engine.getGraph(true);
        process.stdout.write(`${JSON.stringify(graph, null, 2)}\n`);
      }
      return;
    }

    case 'diff': {
      const mode: DiffMode = flags.base ? 'branch' : 'working';
      const engine = new SysGraphEngine({
        rootPaths,
        initialDiffMode: mode,
        initialDiffBaseRef: flags.base,
      });
      const diff = await engine.getArchitecturalDiff(mode, flags.base);
      process.stdout.write(`${JSON.stringify(diff, null, 2)}\n`);
      return;
    }

    default: {
      process.stderr.write(`Unknown command: ${subcommand}\n\n`);
      printHelp();
      process.exit(1);
    }
  }
}

function parseFlags(tokens: string[]): {
  positional: string[];
  flags: Record<string, string>;
} {
  const positional: string[] = [];
  const flags: Record<string, string> = {};

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.startsWith('--')) {
      const key = t.slice(2);
      const eqIdx = key.indexOf('=');
      if (eqIdx > 0) {
        flags[key.slice(0, eqIdx)] = key.slice(eqIdx + 1);
      } else if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith('--')) {
        flags[key] = tokens[++i]!;
      } else {
        flags[key] = 'true';
      }
    } else {
      positional.push(t);
    }
  }
  return { positional, flags };
}

function printHelp(): void {
  process.stdout.write(`SysGraph CLI — Local-first Visual Architecture & 3-Way MCP Engine

Usage:
  sysgraph serve [repoPaths...] [--port 4590]
  sysgraph mcp   [repoPaths...]
  sysgraph dump  [repoPaths...] [--tier 2] [--diff working|branch|off] [--base main]
  sysgraph diff  [repoPaths...] [--base main]
`);
}

main().catch((err) => {
  process.stderr.write(`SysGraph fatal error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});

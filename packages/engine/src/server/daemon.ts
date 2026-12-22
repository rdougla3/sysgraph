import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ActiveHighlightSchema,
  ClientToServerMessageSchema,
  DiffModeSchema,
  FocusCommandSchema,
  type ActiveHighlight,
  type FocusCommand,
  type ServerToClientMessage,
  type SystemGraph,
} from '@sysgraph/schema';
import { SysGraphEngine } from '../workspace/engine.js';
import {
  computeWorkspaceKey,
  registerDaemon,
  unregisterDaemon,
} from './daemon-registry.js';

export interface ResolvedFileTarget {
  filePath: string;
  absPath: string;
  repoId?: string;
  line?: number;
  isDirectory: boolean;
}

export interface DaemonOptions {
  rootPaths: string[];
  port?: number;
  token?: string;
  uiDistDir?: string;
  watchFiles?: boolean;
  registerInCache?: boolean;
  onOpenFile?: (target: ResolvedFileTarget) => Promise<void> | void;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

export class SysGraphDaemon {
  readonly engine: SysGraphEngine;
  readonly token: string;
  readonly rootPaths: string[];
  readonly workspaceKey: string;
  private readonly requestedPort: number;
  private readonly uiDistDir: string;
  private readonly watchFiles: boolean;
  private readonly registerInCache: boolean;
  private readonly onOpenFile?: (target: ResolvedFileTarget) => Promise<void> | void;

  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private watchers: fs.FSWatcher[] = [];
  private debounceTimer: NodeJS.Timeout | null = null;
  private activeHighlight: ActiveHighlight | null = null;
  private boundPort = 0;

  constructor(options: DaemonOptions) {
    this.rootPaths = options.rootPaths.map((p) => path.resolve(p));
    this.workspaceKey = computeWorkspaceKey(this.rootPaths);
    this.engine = new SysGraphEngine({ rootPaths: this.rootPaths });
    this.token = options.token ?? crypto.randomBytes(24).toString('hex');
    this.requestedPort = options.port ?? 0;
    this.uiDistDir = options.uiDistDir ?? resolveDefaultUiDistDir();
    this.watchFiles = options.watchFiles ?? true;
    this.registerInCache = options.registerInCache ?? true;
    this.onOpenFile = options.onOpenFile;
  }

  getPort(): number {
    return this.boundPort;
  }

  getBrowserUrl(): string {
    return `http://127.0.0.1:${this.boundPort}/?token=${this.token}`;
  }

  getWebSocketUrl(): string {
    return `ws://127.0.0.1:${this.boundPort}/ws?token=${this.token}`;
  }

  getActiveHighlight(): ActiveHighlight | null {
    return this.activeHighlight;
  }

  async start(): Promise<{ port: number; url: string; wsUrl: string; token: string }> {
    // Pre-warm initial graph snapshot
    await this.engine.getGraph(true);

    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (request, socket, head) => {
      if (!this.isAuthorizedRequest(request)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(request, socket, head, (ws) => {
        this.wss!.emit('connection', ws, request);
      });
    });

    this.wss.on('connection', (ws) => {
      void this.handleWsConnection(ws);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.requestedPort, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });

    if (this.watchFiles) {
      this.startFileWatchers();
    }

    if (this.registerInCache) {
      await registerDaemon({
        workspaceKey: this.workspaceKey,
        rootPaths: this.rootPaths,
        port: this.boundPort,
        token: this.token,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      });
    }

    return {
      port: this.boundPort,
      url: this.getBrowserUrl(),
      wsUrl: this.getWebSocketUrl(),
      token: this.token,
    };
  }

  async stop(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // Ignore close error
      }
    }
    this.watchers = [];

    if (this.registerInCache) {
      await unregisterDaemon(this.workspaceKey, process.pid).catch(() => undefined);
    }

    if (this.wss) {
      for (const client of this.wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }

    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  async triggerRefresh(): Promise<SystemGraph> {
    const graph = await this.engine.rebuild();
    this.broadcast({
      type: 'graph_snapshot',
      graph,
      highlight: this.activeHighlight,
    });
    return graph;
  }

  setHighlight(highlight: ActiveHighlight | null): void {
    this.activeHighlight = highlight;
    this.broadcast({
      type: 'highlight_update',
      highlight,
    });
  }

  sendFocusCommand(command: FocusCommand): void {
    this.broadcast({
      type: 'focus_command',
      command,
    });
  }

  private broadcast(msg: ServerToClientMessage): void {
    if (!this.wss) return;
    const payload = JSON.stringify(msg);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  private async handleWsConnection(ws: WebSocket): Promise<void> {
    const graph = await this.engine.getGraph();
    const initialMsg: ServerToClientMessage = {
      type: 'graph_snapshot',
      graph,
      highlight: this.activeHighlight,
    };
    ws.send(JSON.stringify(initialMsg));

    ws.on('message', (raw) => {
      void (async () => {
        try {
          const data = JSON.parse(String(raw));
          const msg = ClientToServerMessageSchema.parse(data);
          switch (msg.type) {
            case 'refresh': {
              await this.triggerRefresh();
              break;
            }
            case 'set_diff_mode': {
              const updated = await this.engine.setDiffMode(msg.mode, msg.baseRef);
              this.broadcast({
                type: 'graph_snapshot',
                graph: updated,
                highlight: this.activeHighlight,
              });
              break;
            }
            case 'clear_highlights': {
              this.setHighlight(null);
              break;
            }
            case 'save_position': {
              await this.engine.savePosition(msg.nodeId, msg.x, msg.y);
              break;
            }
            case 'open_file': {
              await this.handleOpenFileRequest(msg);
              break;
            }
          }
        } catch (err) {
          ws.send(
            JSON.stringify({
              type: 'error',
              message: err instanceof Error ? err.message : 'Invalid client message',
            } satisfies ServerToClientMessage),
          );
        }
      })();
    });
  }

  private async handleOpenFileRequest(req: {
    filePath: string;
    absPath?: string;
    repoId?: string;
    line?: number;
  }): Promise<void> {
    const resolved = resolveWorkspaceTargetPath(this.rootPaths, req);
    if (!resolved) return;

    const target: ResolvedFileTarget = {
      filePath: req.filePath,
      absPath: resolved.absPath,
      repoId: req.repoId,
      line: req.line,
      isDirectory: resolved.isDirectory,
    };

    if (this.onOpenFile) {
      await this.onOpenFile(target);
      return;
    }

    // Standalone CLI fallback: invoke local IDE CLI (`agy`, `code`, or `cursor`)
    openInLocalEditorCli(target.absPath, target.isDirectory ? undefined : target.line);
  }

  private isAuthorizedRequest(req: http.IncomingMessage): boolean {
    const authHeader = req.headers.authorization;
    if (authHeader === `Bearer ${this.token}`) return true;

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.searchParams.get('token') === this.token) return true;

    const cookieHeader = req.headers.cookie ?? '';
    for (const part of cookieHeader.split(';')) {
      const [k, v] = part.trim().split('=');
      if (k === 'sysgraph_token' && v === this.token) return true;
    }
    return false;
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${this.boundPort}`);

    // API endpoints strictly enforce per-session bearer/query/cookie token
    if (reqUrl.pathname.startsWith('/api/')) {
      if (!this.isAuthorizedRequest(req)) {
        this.sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      try {
        if (req.method === 'GET' && reqUrl.pathname === '/api/health') {
          this.sendJson(res, 200, {
            ok: true,
            pid: process.pid,
            rootPaths: this.rootPaths,
          });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/graph') {
          const graph = await this.engine.getGraph();
          this.sendJson(res, 200, { graph, highlight: this.activeHighlight });
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/refresh') {
          const graph = await this.triggerRefresh();
          this.sendJson(res, 200, { ok: true, stats: graph.stats });
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/diff-mode') {
          const body = (await readJsonBody(req)) as { mode?: unknown; baseRef?: string };
          const mode = DiffModeSchema.parse(body?.mode);
          const graph = await this.engine.setDiffMode(mode, body?.baseRef);
          this.broadcast({
            type: 'graph_snapshot',
            graph,
            highlight: this.activeHighlight,
          });
          this.sendJson(res, 200, { ok: true, stats: graph.stats });
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/highlight') {
          const body = (await readJsonBody(req)) as { highlight?: unknown };
          const parsed =
            body?.highlight === null ? null : ActiveHighlightSchema.parse(body?.highlight);
          this.setHighlight(parsed);
          this.sendJson(res, 200, { ok: true });
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/focus') {
          const body = await readJsonBody(req);
          const cmd = FocusCommandSchema.parse(body);
          this.sendFocusCommand(cmd);
          this.sendJson(res, 200, { ok: true });
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/open-file') {
          const body = (await readJsonBody(req)) as {
            filePath?: string;
            absPath?: string;
            repoId?: string;
            line?: number;
          };
          if (typeof body?.filePath === 'string') {
            await this.handleOpenFileRequest({
              filePath: body.filePath,
              absPath: typeof body.absPath === 'string' ? body.absPath : undefined,
              repoId: typeof body.repoId === 'string' ? body.repoId : undefined,
              line: typeof body.line === 'number' ? body.line : undefined,
            });
          }
          this.sendJson(res, 200, { ok: true });
          return;
        }

        this.sendJson(res, 404, { error: 'Not found' });
        return;
      } catch (err) {
        this.sendJson(res, 400, {
          error: err instanceof Error ? err.message : 'Bad request',
        });
        return;
      }
    }

    // Static UI assets require session token via ?token= or sysgraph_token cookie
    if (!this.isAuthorizedRequest(req)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unauthorized: open SysGraph using the authenticated URL from `sysgraph serve` or VS Code.');
      return;
    }

    if (reqUrl.searchParams.get('token') === this.token) {
      res.setHeader(
        'Set-Cookie',
        `sysgraph_token=${this.token}; HttpOnly; SameSite=Strict; Path=/`,
      );
    }

    await this.serveStaticUi(reqUrl.pathname, res);
  }

  private async serveStaticUi(pathname: string, res: http.ServerResponse): Promise<void> {
    const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = path.resolve(this.uiDistDir, safeRel);
    if (!candidate.startsWith(path.resolve(this.uiDistDir))) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    try {
      let targetPath = candidate;
      const stat = await fsp.stat(targetPath).catch(() => null);
      if (!stat || stat.isDirectory()) {
        targetPath = path.join(this.uiDistDir, 'index.html');
      }
      const ext = path.extname(targetPath);
      const mime = MIME_TYPES[ext] ?? 'application/octet-stream';

      if (path.basename(targetPath) === 'index.html') {
        let html = await fsp.readFile(targetPath, 'utf8');
        const bootstrapScript = `<script>window.__SYSGRAPH_CONFIG__ = ${JSON.stringify({
          wsUrl: this.getWebSocketUrl(),
          apiBaseUrl: `http://127.0.0.1:${this.boundPort}`,
          token: this.token,
        })};</script>`;
        html = html.includes('</head>')
          ? html.replace('</head>', `${bootstrapScript}\n</head>`)
          : `${bootstrapScript}\n${html}`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      const buf = await fsp.readFile(targetPath);
      res.writeHead(200, { 'Content-Type': mime });
      res.end(buf);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('SysGraph UI bundle not built yet. Run `pnpm --filter @sysgraph/ui build`.');
    }
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  }

  private startFileWatchers(): void {
    for (const rootPath of this.rootPaths) {
      try {
        const watcher = fs.watch(rootPath, { recursive: true }, (_event, filename) => {
          if (!filename) return;
          const norm = filename.replace(/\\/g, '/');
          if (
            norm.startsWith('.git/objects') ||
            norm.startsWith('.git/logs') ||
            norm.endsWith('.lock') ||
            norm.includes('node_modules/') ||
            norm.includes('/dist/') ||
            norm.startsWith('dist/') ||
            norm.includes('/build/') ||
            norm.startsWith('build/') ||
            norm.includes('/cmake-build-') ||
            norm.startsWith('cmake-build-') ||
            norm.includes('/target/') ||
            norm.startsWith('target/') ||
            norm.includes('/out/') ||
            norm.startsWith('out/')
          ) {
            return;
          }
          if (this.debounceTimer) clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            void this.triggerRefresh();
          }, 250);
        });
        this.watchers.push(watcher);
      } catch {
        // Recursive fs.watch unsupported or inaccessible on this mount
      }
    }
  }
}

function resolveDefaultUiDistDir(): string {
  const here =
    typeof __dirname === 'string'
      ? __dirname
      : typeof import.meta?.url === 'string' && import.meta.url
        ? path.dirname(fileURLToPath(import.meta.url))
        : process.cwd();
  // Works both from src/server/daemon.ts, dist/index.js, and bundled dist/mcp-cli.cjs
  const candidates = [
    path.resolve(here, 'ui'),
    path.resolve(here, '../../../ui/dist'),
    path.resolve(here, '../../ui/dist'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0]!;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const DIRECTORY_ENTRY_CANDIDATES = [
  'CMakeLists.txt',
  'src/index.ts',
  'src/index.tsx',
  'index.ts',
  'index.tsx',
  'src/main.ts',
  'src/main.tsx',
  'src/App.tsx',
  'src/main.cpp',
  'main.cpp',
  'src/main.c',
  'main.c',
  'main.py',
  '__init__.py',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'angular.json',
  'package.json',
  'pyproject.toml',
  'wrangler.jsonc',
  'wrangler.json',
  'wrangler.toml',
  'Dockerfile',
];

function slugifyRepoName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
}

export function resolveWorkspaceTargetPath(
  rootPaths: string[],
  req: { filePath: string; absPath?: string; repoId?: string },
): { absPath: string; isDirectory: boolean } | null {
  let candidate: string | null = null;

  if (req.absPath && path.isAbsolute(req.absPath) && fs.existsSync(req.absPath)) {
    candidate = req.absPath;
  } else if (path.isAbsolute(req.filePath) && fs.existsSync(req.filePath)) {
    candidate = req.filePath;
  } else {
    // 1. Match explicit repoId against workspace root folder names
    if (req.repoId) {
      const targetSlug = slugifyRepoName(req.repoId);
      const matchedRoot = rootPaths.find((r) => {
        const base = path.basename(r);
        return base === req.repoId || slugifyRepoName(base) === targetSlug;
      });
      if (matchedRoot) {
        const joined = path.join(matchedRoot, req.filePath);
        if (fs.existsSync(joined)) {
          candidate = joined;
        }
      }
    }

    // 2. Check all roots for an existing relative path match
    if (!candidate) {
      for (const root of rootPaths) {
        const joined = path.join(root, req.filePath);
        if (fs.existsSync(joined)) {
          candidate = joined;
          break;
        }
      }
    }

    // 3. Fallback to absPath or primary root
    if (!candidate) {
      if (req.absPath && path.isAbsolute(req.absPath)) {
        candidate = req.absPath;
      } else if (rootPaths[0]) {
        candidate = path.join(rootPaths[0], req.filePath);
      }
    }
  }

  if (!candidate) return null;

  try {
    const st = fs.statSync(candidate);
    if (st.isDirectory()) {
      for (const entryRel of DIRECTORY_ENTRY_CANDIDATES) {
        const entryAbs = path.join(candidate, entryRel);
        if (fs.existsSync(entryAbs) && fs.statSync(entryAbs).isFile()) {
          return { absPath: entryAbs, isDirectory: false };
        }
      }
      return { absPath: candidate, isDirectory: true };
    }
  } catch {
    // Path may not exist on disk (e.g. deleted file in git diff); open path as file so VS Code handles cleanly
  }

  return { absPath: candidate, isDirectory: false };
}

function openInLocalEditorCli(absPath: string, line?: number): void {
  const gotoTarget = line && line > 0 ? `${absPath}:${line}` : absPath;
  const editors = ['agy', 'code', 'cursor'];

  const tryNext = (idx: number) => {
    if (idx >= editors.length) return;
    const bin = editors[idx]!;
    try {
      const child = spawn(bin, ['-g', gotoTarget], {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => tryNext(idx + 1));
      child.unref();
    } catch {
      tryNext(idx + 1);
    }
  };

  tryNext(0);
}

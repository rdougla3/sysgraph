import path from 'node:path';
import * as vscode from 'vscode';
import {
  SysGraphDaemon,
  touchDaemonActivity,
} from '@sysgraph/engine';
import { openResolvedTargetInVsCode } from './editorOpener.js';
import {
  discoverWorkspaceProjectCandidates,
  type ProjectStore,
} from './projectStore.js';

export interface ActiveDaemonInfo {
  projectPath: string;
  projectName: string;
  port: number;
  url: string;
  wsUrl: string;
  token: string;
}

interface ManagedProjectDaemon {
  projectPath: string;
  daemon: SysGraphDaemon;
  startPromise: Promise<ActiveDaemonInfo>;
  disposables: vscode.Disposable[];
  debounceTimer: NodeJS.Timeout | null;
  lastUsedAt: number;
}

const MAX_WARM_DAEMONS = 3;

export class DaemonManager implements vscode.Disposable {
  private readonly entries = new Map<string, ManagedProjectDaemon>();
  private activeProjectPath: string | null = null;
  private readonly _onDidChangeActiveProject = new vscode.EventEmitter<string | null>();
  readonly onDidChangeActiveProject = this._onDidChangeActiveProject.event;

  constructor(private readonly extensionPath: string) {
    // Zero watchers or AST work on extension activation (0ms startup cost)
  }

  getUiDistDir(): string {
    return path.join(this.extensionPath, 'dist', 'ui');
  }

  getMcpCliPath(): string {
    return path.join(this.extensionPath, 'dist', 'mcp-cli.cjs');
  }

  getActiveProjectPath(): string | null {
    return this.activeProjectPath;
  }

  resolveProjectForFile(absFilePath: string, projectStore: ProjectStore): string | null {
    const normFile = path.resolve(absFilePath);

    if (
      this.activeProjectPath &&
      (normFile === this.activeProjectPath ||
        normFile.startsWith(`${this.activeProjectPath}${path.sep}`))
    ) {
      return this.activeProjectPath;
    }

    const candidates = [
      ...projectStore.getProjects().map((p) => p.path),
      ...discoverWorkspaceProjectCandidates().map((c) => c.path),
    ];

    let bestMatch: string | null = null;
    for (const root of candidates) {
      const normRoot = path.resolve(root);
      if (normFile === normRoot || normFile.startsWith(`${normRoot}${path.sep}`)) {
        if (!bestMatch || normRoot.length > bestMatch.length) {
          bestMatch = normRoot;
        }
      }
    }
    return bestMatch;
  }

  resolveBestDefaultProject(projectStore: ProjectStore): string | null {
    if (this.activeProjectPath) return this.activeProjectPath;

    const activeEditorPath = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (activeEditorPath) {
      const matched = this.resolveProjectForFile(activeEditorPath, projectStore);
      if (matched) return matched;
    }

    const candidates = discoverWorkspaceProjectCandidates();
    if (candidates.length === 1) {
      return candidates[0]!.path;
    }

    const saved = projectStore.getProjects();
    if (saved.length === 1 && candidates.length === 0) {
      return saved[0]!.path;
    }

    return null;
  }

  async ensureProjectStarted(rawProjectPath: string): Promise<ActiveDaemonInfo> {
    const projectPath = path.resolve(rawProjectPath);
    const projectName = path.basename(projectPath) || projectPath;

    if (this.activeProjectPath !== projectPath) {
      this.activeProjectPath = projectPath;
      this._onDidChangeActiveProject.fire(projectPath);
    }

    const existing = this.entries.get(projectPath);
    if (existing) {
      existing.lastUsedAt = Date.now();
      void touchDaemonActivity(existing.daemon.workspaceKey);
      return existing.startPromise;
    }

    // Evict oldest inactive background daemon if pool is full
    if (this.entries.size >= MAX_WARM_DAEMONS) {
      let oldest: ManagedProjectDaemon | null = null;
      for (const entry of this.entries.values()) {
        if (entry.projectPath === projectPath) continue;
        if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) {
          oldest = entry;
        }
      }
      if (oldest) {
        this.entries.delete(oldest.projectPath);
        await this.disposeEntry(oldest);
      }
    }

    process.env.SYSGRAPH_WASMS_DIR = path.join(this.extensionPath, 'dist', 'wasms');

    const daemon = new SysGraphDaemon({
      rootPaths: [projectPath],
      uiDistDir: this.getUiDistDir(),
      watchFiles: false, // Scoped VS Code RelativePattern watcher attached lazily below
      registerInCache: true,
      onOpenFile: async (target) => {
        await openResolvedTargetInVsCode(target);
      },
    });

    const entry: ManagedProjectDaemon = {
      projectPath,
      daemon,
      disposables: [],
      debounceTimer: null,
      lastUsedAt: Date.now(),
      startPromise: daemon.start().then((info) => ({
        projectPath,
        projectName,
        ...info,
      })),
    };

    this.attachScopedWatcher(entry);
    this.entries.set(projectPath, entry);

    try {
      return await entry.startPromise;
    } catch (err) {
      this.entries.delete(projectPath);
      await this.disposeEntry(entry);
      throw err;
    }
  }

  async refreshActiveProject(): Promise<void> {
    if (!this.activeProjectPath) return;
    const entry = this.entries.get(this.activeProjectPath);
    if (entry) {
      await entry.daemon.triggerRefresh();
    }
  }

  async stopProjectDaemon(rawProjectPath: string): Promise<void> {
    const projectPath = path.resolve(rawProjectPath);
    const entry = this.entries.get(projectPath);
    if (entry) {
      this.entries.delete(projectPath);
      await this.disposeEntry(entry);
    }
    if (this.activeProjectPath === projectPath) {
      this.activeProjectPath = null;
      this._onDidChangeActiveProject.fire(null);
    }
  }

  private attachScopedWatcher(entry: ManagedProjectDaemon): void {
    const pattern = new vscode.RelativePattern(vscode.Uri.file(entry.projectPath), '**/*');
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);

    const shouldRefresh = (uri: vscode.Uri): boolean => {
      const p = uri.fsPath.replace(/\\/g, '/');
      return !(
        p.includes('/node_modules/') ||
        p.includes('/.git/objects/') ||
        p.includes('/.git/logs/') ||
        p.includes('/dist/') ||
        p.includes('/build/') ||
        p.includes('/cmake-build-') ||
        p.includes('/out/') ||
        p.includes('/target/') ||
        p.includes('/.angular/') ||
        p.includes('/.gradle/') ||
        p.includes('/.wrangler/') ||
        p.endsWith('.class') ||
        p.endsWith('.o') ||
        p.endsWith('.obj') ||
        p.endsWith('.spv') ||
        p.endsWith('.lock')
      );
    };

    const schedule = () => {
      if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
      entry.debounceTimer = setTimeout(() => {
        void entry.daemon.triggerRefresh();
      }, 220);
    };

    entry.disposables.push(
      watcher,
      watcher.onDidChange((u) => {
        if (shouldRefresh(u)) schedule();
      }),
      watcher.onDidCreate((u) => {
        if (shouldRefresh(u)) schedule();
      }),
      watcher.onDidDelete((u) => {
        if (shouldRefresh(u)) schedule();
      }),
    );
  }

  private async disposeEntry(entry: ManagedProjectDaemon): Promise<void> {
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    for (const d of entry.disposables) {
      d.dispose();
    }
    entry.disposables.length = 0;
    await entry.daemon.stop().catch(() => undefined);
  }

  dispose(): void {
    this._onDidChangeActiveProject.dispose();
    for (const entry of this.entries.values()) {
      void this.disposeEntry(entry);
    }
    this.entries.clear();
  }
}

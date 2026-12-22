import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';

const STORAGE_KEY = 'sysgraph.savedProjects.v1';

const PROJECT_MANIFEST_MARKERS = [
  '.sysgraph.yaml',
  '.sysgraph.yml',
  'CMakeLists.txt',
  'Makefile',
  'package.json',
  'pnpm-workspace.yaml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'pyproject.toml',
  'wrangler.jsonc',
  'wrangler.json',
  'wrangler.toml',
  'compose.yaml',
  'compose.yml',
  'docker-compose.yml',
  'docker-compose.yaml',
  'Cargo.toml',
  'go.mod',
];

export interface SavedSysGraphProject {
  path: string;
  name: string;
  lastOpenedAt: string;
}

export class ProjectStore implements vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly globalState: vscode.Memento) {}

  getProjects(): SavedSysGraphProject[] {
    const raw = this.globalState.get<SavedSysGraphProject[]>(STORAGE_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((p) => p && typeof p.path === 'string' && fs.existsSync(p.path))
      .sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  }

  async recordOpenedProject(folderPath: string): Promise<SavedSysGraphProject> {
    const resolved = path.resolve(folderPath);
    const name = path.basename(resolved) || resolved;
    const now = new Date().toISOString();

    const current = this.globalState.get<SavedSysGraphProject[]>(STORAGE_KEY, []);
    const filtered = Array.isArray(current)
      ? current.filter((p) => p && path.resolve(p.path) !== resolved)
      : [];

    const entry: SavedSysGraphProject = {
      path: resolved,
      name,
      lastOpenedAt: now,
    };
    const next = [entry, ...filtered].slice(0, 30);
    await this.globalState.update(STORAGE_KEY, next);
    this._onDidChange.fire();
    return entry;
  }

  async removeProject(folderPath: string): Promise<void> {
    const resolved = path.resolve(folderPath);
    const current = this.globalState.get<SavedSysGraphProject[]>(STORAGE_KEY, []);
    const next = Array.isArray(current)
      ? current.filter((p) => p && path.resolve(p.path) !== resolved)
      : [];
    await this.globalState.update(STORAGE_KEY, next);
    this._onDidChange.fire();
  }

  dispose(): void {
    this._onDidChange.dispose();
  }
}

export function formatCompactPath(absPath: string): string {
  const home = os.homedir();
  if (absPath === home) return '~';
  if (absPath.startsWith(`${home}${path.sep}`)) {
    return `~/${absPath.slice(home.length + 1).replace(/\\/g, '/')}`;
  }
  return absPath;
}

function looksLikeProjectRoot(dirPath: string): boolean {
  try {
    if (fs.existsSync(path.join(dirPath, '.git'))) return true;
    return PROJECT_MANIFEST_MARKERS.some((m) => fs.existsSync(path.join(dirPath, m)));
  } catch {
    return false;
  }
}

export function discoverWorkspaceProjectCandidates(): Array<{
  path: string;
  name: string;
  detail: string;
}> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const seen = new Set<string>();
  const candidates: Array<{ path: string; name: string; detail: string }> = [];

  const addCandidate = (dirPath: string, detailPrefix: string) => {
    const resolved = path.resolve(dirPath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push({
      path: resolved,
      name: path.basename(resolved) || resolved,
      detail: `${detailPrefix} • ${formatCompactPath(resolved)}`,
    });
  };

  for (const wf of folders) {
    const root = wf.uri.fsPath;
    if (looksLikeProjectRoot(root)) {
      addCandidate(root, 'Workspace root');
    }

    // Also scan 1-level child folders in case a parent container folder (e.g. ~/sandbox) is open
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
          continue;
        }
        const subDir = path.join(root, entry.name);
        if (looksLikeProjectRoot(subDir)) {
          addCandidate(subDir, `Project in ${path.basename(root)}`);
        }
      }
    } catch {
      // Ignore unreadable directories
    }

    if (!seen.has(path.resolve(root))) {
      addCandidate(root, 'Workspace folder');
    }
  }

  return candidates;
}

export async function promptUserForProjectFolder(
  projectStore: ProjectStore,
): Promise<string | null> {
  const saved = projectStore.getProjects();
  const candidates = discoverWorkspaceProjectCandidates();

  if (saved.length === 0 && candidates.length === 0) {
    return browseForFolderDialog();
  }

  interface ProjectQuickPickItem extends vscode.QuickPickItem {
    projectPath?: string;
    action?: 'browse';
  }

  const items: ProjectQuickPickItem[] = [];
  const listedPaths = new Set<string>();

  if (candidates.length > 0) {
    items.push({
      label: 'Current Workspace Projects',
      kind: vscode.QuickPickItemKind.Separator,
    });
    for (const c of candidates) {
      listedPaths.add(c.path);
      items.push({
        label: `$(folder-library) ${c.name}`,
        description: formatCompactPath(c.path),
        detail: c.detail,
        projectPath: c.path,
      });
    }
  }

  const extraSaved = saved.filter((s) => !listedPaths.has(s.path));
  if (extraSaved.length > 0) {
    items.push({
      label: 'Recent SysGraph Projects',
      kind: vscode.QuickPickItemKind.Separator,
    });
    for (const s of extraSaved) {
      items.push({
        label: `$(history) ${s.name}`,
        description: formatCompactPath(s.path),
        projectPath: s.path,
      });
    }
  }

  items.push(
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    {
      label: '$(folder-opened) Browse for Project Folder...',
      description: 'Choose any repository or project directory on disk',
      action: 'browse',
    },
  );

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Open Project in SysGraph',
    placeHolder: 'Select a workspace project or browse for a folder',
    matchOnDescription: true,
    matchOnDetail: true,
  });

  if (!picked) return null;
  if (picked.action === 'browse') {
    return browseForFolderDialog();
  }
  return picked.projectPath ?? null;
}

async function browseForFolderDialog(): Promise<string | null> {
  const defaultUri = vscode.workspace.workspaceFolders?.[0]?.uri;
  const picked = await vscode.window.showOpenDialog({
    title: 'Select Project Folder for SysGraph',
    openLabel: 'Open in SysGraph',
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    defaultUri,
  });
  return picked?.[0]?.fsPath ?? null;
}

import * as vscode from 'vscode';
import type { DaemonManager } from './daemonManager.js';
import {
  formatCompactPath,
  type ProjectStore,
  type SavedSysGraphProject,
} from './projectStore.js';

export class SysGraphProjectItem extends vscode.TreeItem {
  constructor(
    readonly project: SavedSysGraphProject,
    readonly isActive: boolean,
  ) {
    super(project.name, vscode.TreeItemCollapsibleState.None);

    const compact = formatCompactPath(project.path);
    this.description = isActive ? `Active • ${compact}` : compact;
    this.tooltip = new vscode.MarkdownString(
      `**${project.name}**\n\n\`${project.path}\`\n\n${
        isActive ? '*(Currently open in SysGraph Canvas)*' : 'Click to open in SysGraph Canvas'
      }`,
    );
    this.contextValue = 'sysgraphProject';
    this.iconPath = isActive
      ? new vscode.ThemeIcon('type-hierarchy', new vscode.ThemeColor('charts.blue'))
      : new vscode.ThemeIcon('folder-library');
    this.command = {
      command: 'sysgraph.openProject',
      title: 'Open in SysGraph',
      arguments: [project.path],
    };
  }
}

export class SysGraphSidebarProvider
  implements vscode.TreeDataProvider<SysGraphProjectItem>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    SysGraphProjectItem | undefined | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly projectStore: ProjectStore,
    private readonly daemonManager: DaemonManager,
  ) {
    this.disposables.push(
      this.projectStore.onDidChange(() => this.refresh()),
      this.daemonManager.onDidChangeActiveProject(() => this.refresh()),
    );
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: SysGraphProjectItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: SysGraphProjectItem): SysGraphProjectItem[] {
    if (element) return [];
    const activePath = this.daemonManager.getActiveProjectPath();
    return this.projectStore
      .getProjects()
      .map((proj) => new SysGraphProjectItem(proj, proj.path === activePath));
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

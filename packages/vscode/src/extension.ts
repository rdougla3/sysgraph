import path from 'node:path';
import * as vscode from 'vscode';
import { CanvasPanelManager } from './canvasPanel.js';
import { DaemonManager } from './daemonManager.js';
import {
  runConfigureMcpInteractive,
  tryRegisterNativeVsCodeMcpProvider,
} from './mcpIntegration.js';
import {
  ProjectStore,
  promptUserForProjectFolder,
} from './projectStore.js';
import {
  SysGraphProjectItem,
  SysGraphSidebarProvider,
} from './sidebarProvider.js';

export function activate(context: vscode.ExtensionContext): void {
  const projectStore = new ProjectStore(context.globalState);
  const daemonManager = new DaemonManager(context.extensionPath);
  const canvasManager = new CanvasPanelManager(daemonManager, projectStore);
  const sidebarProvider = new SysGraphSidebarProvider(projectStore, daemonManager);

  const treeView = vscode.window.createTreeView('sysgraph.projectsView', {
    treeDataProvider: sidebarProvider,
    showCollapseAll: false,
  });

  // Register zero-config VS Code LM MCP provider where supported by the host IDE
  tryRegisterNativeVsCodeMcpProvider(context, daemonManager);

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    95,
  );
  const updateStatusBarText = (activePath: string | null) => {
    statusBarItem.text = activePath
      ? `$(type-hierarchy) SysGraph: ${path.basename(activePath)}`
      : '$(type-hierarchy) SysGraph';
    statusBarItem.tooltip = activePath
      ? `Open SysGraph Canvas (${activePath})`
      : 'Open SysGraph Architecture Canvas';
  };
  updateStatusBarText(null);
  statusBarItem.command = 'sysgraph.openCanvas';
  statusBarItem.show();

  const resolveOrPromptProject = async (): Promise<string | null> => {
    const auto = daemonManager.resolveBestDefaultProject(projectStore);
    if (auto) return auto;
    return promptUserForProjectFolder(projectStore);
  };

  context.subscriptions.push(
    projectStore,
    daemonManager,
    canvasManager,
    sidebarProvider,
    treeView,
    statusBarItem,
    daemonManager.onDidChangeActiveProject(updateStatusBarText),

    // 1. Open Architecture Canvas (Status Bar, Editor Title, Command Palette)
    vscode.commands.registerCommand('sysgraph.openCanvas', async () => {
      try {
        const target = await resolveOrPromptProject();
        if (!target) return;
        await canvasManager.openProject(target);
      } catch (err) {
        void vscode.window.showErrorMessage(
          `SysGraph: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),

    // 2. Select / Add Project Folder (Sidebar Welcome Button & Sidebar '+' Header Button)
    vscode.commands.registerCommand('sysgraph.selectProject', async () => {
      try {
        const picked = await promptUserForProjectFolder(projectStore);
        if (!picked) return;
        await canvasManager.openProject(picked);
      } catch (err) {
        void vscode.window.showErrorMessage(
          `SysGraph: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),

    // 3. Open Specific Project (Clicking a Saved Project Row in the Left Sidebar)
    vscode.commands.registerCommand(
      'sysgraph.openProject',
      async (arg?: string | SysGraphProjectItem) => {
        try {
          const targetPath =
            typeof arg === 'string'
              ? arg
              : arg instanceof SysGraphProjectItem
                ? arg.project.path
                : await promptUserForProjectFolder(projectStore);
          if (!targetPath) return;
          await canvasManager.openProject(targetPath);
        } catch (err) {
          void vscode.window.showErrorMessage(
            `SysGraph: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    ),

    // 4. Explorer Right-Click Folder -> "Open in SysGraph"
    vscode.commands.registerCommand(
      'sysgraph.openFolderInSysGraph',
      async (resourceUri?: vscode.Uri) => {
        try {
          const folderPath = resourceUri?.fsPath ?? (await promptUserForProjectFolder(projectStore));
          if (!folderPath) return;
          await canvasManager.openProject(folderPath);
        } catch (err) {
          void vscode.window.showErrorMessage(
            `SysGraph: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    ),

    // 5. Remove Saved Project from Sidebar List
    vscode.commands.registerCommand(
      'sysgraph.removeProject',
      async (arg?: SysGraphProjectItem | string) => {
        const targetPath =
          typeof arg === 'string'
            ? arg
            : arg instanceof SysGraphProjectItem
              ? arg.project.path
              : null;
        if (!targetPath) return;
        await projectStore.removeProject(targetPath);
        await daemonManager.stopProjectDaemon(targetPath);
      },
    ),

    // 6. Open Canvas in External Browser (works from Command Palette or inline Sidebar button)
    vscode.commands.registerCommand(
      'sysgraph.openInBrowser',
      async (arg?: SysGraphProjectItem | string) => {
        try {
          const targetPath =
            typeof arg === 'string'
              ? arg
              : arg instanceof SysGraphProjectItem
                ? arg.project.path
                : await resolveOrPromptProject();
          if (!targetPath) return;
          await projectStore.recordOpenedProject(targetPath);
          const info = await daemonManager.ensureProjectStarted(targetPath);
          await vscode.env.openExternal(vscode.Uri.parse(info.url));
        } catch (err) {
          void vscode.window.showErrorMessage(
            `SysGraph: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    ),

    // 7. Reveal Active Editor File in SysGraph Canvas
    vscode.commands.registerCommand('sysgraph.revealActiveFile', async () => {
      const activeEditor = vscode.window.activeTextEditor;
      if (!activeEditor) {
        void vscode.window.showInformationMessage('Open a source file to reveal it in SysGraph.');
        return;
      }
      const filePath = activeEditor.document.uri.fsPath;
      const projectPath =
        daemonManager.resolveProjectForFile(filePath, projectStore) ??
        (await resolveOrPromptProject());
      if (!projectPath) return;
      await canvasManager.revealFileInProject(projectPath, filePath);
    }),

    // 8. Refresh Active Graph
    vscode.commands.registerCommand('sysgraph.refreshGraph', async () => {
      await daemonManager.refreshActiveProject();
      vscode.window.setStatusBarMessage('$(check) SysGraph refreshed', 2500);
    }),

    // 9. Configure / Copy 3-Way MCP Server
    vscode.commands.registerCommand('sysgraph.copyMcpConfig', async () => {
      await runConfigureMcpInteractive(context.extensionPath, daemonManager);
    }),
  );
}

export function deactivate(): void {
  // Disposables registered in context.subscriptions handle graceful daemon shutdown
}

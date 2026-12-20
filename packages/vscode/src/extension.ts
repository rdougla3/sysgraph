import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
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
import { SysGraphSidebarProvider } from './sidebarProvider.js';

const execFileAsync = promisify(execFile);
const SYSGRAPH_REPO_URL = 'https://github.com/rdougla3/sysgraph.git';

export function activate(context: vscode.ExtensionContext): void {
  const projectStore = new ProjectStore(context.globalState);
  const daemonManager = new DaemonManager(context.extensionPath);
  const canvasManager = new CanvasPanelManager(daemonManager, projectStore);
  const sidebarProvider = new SysGraphSidebarProvider(projectStore, daemonManager);

  const sidebarRegistration = vscode.window.registerWebviewViewProvider(
    SysGraphSidebarProvider.viewType,
    sidebarProvider,
  );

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
    sidebarRegistration,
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

    // 2. Select / Add Project Folder (Sidebar Primary Button & Sidebar '+' Header Button)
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

    // 3. Clone & Open SysGraph Itself (Secondary Gray Footer Button in Empty Sidebar)
    vscode.commands.registerCommand('sysgraph.cloneAndOpenSelf', async () => {
      try {
        const clonedDir = await cloneOrLocateSysGraphDemo();
        if (!clonedDir) return;
        await canvasManager.openProject(clonedDir);
      } catch (err) {
        void vscode.window.showErrorMessage(
          `SysGraph clone failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),

    // 4. Open Specific Project (Clicking a Saved Project Row in the Left Sidebar)
    vscode.commands.registerCommand(
      'sysgraph.openProject',
      async (arg?: string) => {
        try {
          const targetPath =
            typeof arg === 'string' && arg
              ? arg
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

    // 5. Explorer Right-Click Folder -> "Open in SysGraph"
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

    // 6. Remove Saved Project from Sidebar List
    vscode.commands.registerCommand(
      'sysgraph.removeProject',
      async (targetPath?: string) => {
        if (typeof targetPath !== 'string' || !targetPath) return;
        await projectStore.removeProject(targetPath);
        await daemonManager.stopProjectDaemon(targetPath);
      },
    ),

    // 7. Open Canvas in External Browser
    vscode.commands.registerCommand(
      'sysgraph.openInBrowser',
      async (arg?: string) => {
        try {
          const targetPath =
            typeof arg === 'string' && arg ? arg : await resolveOrPromptProject();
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

    // 8. Reveal Active Editor File in SysGraph Canvas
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

    // 9. Refresh Active Graph
    vscode.commands.registerCommand('sysgraph.refreshGraph', async () => {
      await daemonManager.refreshActiveProject();
      vscode.window.setStatusBarMessage('$(check) SysGraph refreshed', 2500);
    }),

    // 10. Configure / Copy 3-Way MCP Server
    vscode.commands.registerCommand('sysgraph.copyMcpConfig', async () => {
      await runConfigureMcpInteractive(context.extensionPath, daemonManager);
    }),
  );
}

async function cloneOrLocateSysGraphDemo(): Promise<string | null> {
  const gitDirCandidate = path.join(os.homedir(), 'Git');
  const defaultParent = fs.existsSync(gitDirCandidate) ? gitDirCandidate : os.homedir();

  const picked = await vscode.window.showOpenDialog({
    title: 'Choose Parent Folder to Clone SysGraph Into',
    openLabel: 'Clone SysGraph Here',
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    defaultUri: vscode.Uri.file(defaultParent),
  });
  const parentDir = picked?.[0]?.fsPath;
  if (!parentDir) return null;

  let targetDir = path.join(parentDir, 'sysgraph');
  if (fs.existsSync(targetDir)) {
    // Reuse existing SysGraph checkout immediately if already present
    const pkgJsonPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { name?: string };
        if (pkg.name === 'sysgraph-monorepo') {
          return targetDir;
        }
      } catch {
        // Fall through to non-colliding folder name
      }
    }
    if (fs.readdirSync(targetDir).length > 0) {
      targetDir = path.join(parentDir, 'sysgraph-demo');
    }
  }

  if (!fs.existsSync(targetDir) || fs.readdirSync(targetDir).length === 0) {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `SysGraph: Cloning rdougla3/sysgraph into ${targetDir}...`,
      },
      async () => {
        await execFileAsync('git', ['clone', '--depth', '1', SYSGRAPH_REPO_URL, targetDir]);
      },
    );
  }

  return targetDir;
}

export function deactivate(): void {
  // Disposables registered in context.subscriptions handle graceful daemon shutdown
}

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  WebviewToHostMessageSchema,
  type HostToWebviewMessage,
} from '@sysgraph/schema';
import type { ActiveDaemonInfo, DaemonManager } from './daemonManager.js';
import { resolveAndOpenInVsCode } from './editorOpener.js';
import type { ProjectStore } from './projectStore.js';

export class CanvasPanelManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | null = null;
  private currentProjectPath: string | null = null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly daemonManager: DaemonManager,
    private readonly projectStore: ProjectStore,
  ) {}

  getCurrentProjectPath(): string | null {
    return this.currentProjectPath;
  }

  async openProject(rawProjectPath: string): Promise<void> {
    const projectPath = path.resolve(rawProjectPath);
    const projectName = path.basename(projectPath) || projectPath;

    const daemonInfo = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: `SysGraph: Loading ${projectName}...`,
      },
      async () => this.daemonManager.ensureProjectStarted(projectPath),
    );

    await this.projectStore.recordOpenedProject(projectPath);

    if (this.panel && this.currentProjectPath === projectPath) {
      this.panel.reveal();
      return;
    }

    const uiDistDir = this.daemonManager.getUiDistDir();

    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'sysgraph.architectureCanvas',
        `SysGraph — ${projectName}`,
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [vscode.Uri.file(uiDistDir)],
        },
      );

      this.panel.onDidDispose(
        () => {
          this.panel = null;
          this.currentProjectPath = null;
        },
        null,
        this.disposables,
      );

      this.panel.webview.onDidReceiveMessage(
        (raw) => {
          void this.handleWebviewMessage(raw);
        },
        null,
        this.disposables,
      );
    } else {
      this.panel.title = `SysGraph — ${projectName}`;
      this.panel.reveal();
    }

    this.currentProjectPath = projectPath;
    this.panel.webview.html = await this.buildWebviewHtml(
      this.panel.webview,
      uiDistDir,
      daemonInfo,
    );
  }

  async revealFileInProject(projectPath: string, absFilePath: string): Promise<void> {
    const wasAlreadyOpen = this.panel !== null && this.currentProjectPath === path.resolve(projectPath);
    await this.openProject(projectPath);
    if (!this.panel) return;

    const msg: HostToWebviewMessage = {
      type: 'reveal_file',
      absPath: absFilePath,
    };
    if (!wasAlreadyOpen) {
      // Allow Webview WebSocket snapshot to hydrate before sending reveal_file
      setTimeout(() => {
        void this.panel?.webview.postMessage(msg);
      }, 450);
    } else {
      await this.panel.webview.postMessage(msg);
    }
  }

  private async handleWebviewMessage(raw: unknown): Promise<void> {
    const parsed = WebviewToHostMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const msg = parsed.data;

    switch (msg.type) {
      case 'open_file': {
        const roots: string[] = [];
        if (this.currentProjectPath) roots.push(this.currentProjectPath);
        for (const wf of vscode.workspace.workspaceFolders ?? []) {
          if (!roots.includes(wf.uri.fsPath)) roots.push(wf.uri.fsPath);
        }
        await resolveAndOpenInVsCode(roots, msg);
        break;
      }

      case 'copy_clipboard': {
        await vscode.env.clipboard.writeText(msg.text);
        vscode.window.setStatusBarMessage(
          `$(check) ${msg.notification ?? 'Copied to clipboard'}`,
          3000,
        );
        break;
      }

      case 'open_external': {
        await vscode.env.openExternal(vscode.Uri.parse(msg.url));
        break;
      }
    }
  }

  private async buildWebviewHtml(
    webview: vscode.Webview,
    uiDistDir: string,
    daemonInfo: ActiveDaemonInfo,
  ): Promise<string> {
    const indexPath = path.join(uiDistDir, 'index.html');
    let html = await fs.readFile(indexPath, 'utf8');
    const nonce = crypto.randomBytes(16).toString('base64');

    // Rewrite relative `./assets/...` URLs into `vscode-webview://` resource URIs
    html = html.replace(
      /(src|href)="\.\/(assets\/[^"]+)"/g,
      (_match, attr: string, relAsset: string) => {
        const assetUri = webview.asWebviewUri(vscode.Uri.file(path.join(uiDistDir, relAsset)));
        return `${attr}="${assetUri.toString()}"`;
      },
    );

    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} data: blob:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src ${webview.cspSource} 'nonce-${nonce}'`,
      `worker-src ${webview.cspSource} blob: data:`,
      `connect-src ws://127.0.0.1:${daemonInfo.port} http://127.0.0.1:${daemonInfo.port}`,
    ].join('; ');

    const isDark =
      vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
      vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast;

    const bootstrap = [
      `<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
      `<script nonce="${nonce}">`,
      `document.documentElement.dataset.theme = ${JSON.stringify(isDark ? 'dark' : 'light')};`,
      `window.__SYSGRAPH_CONFIG__ = ${JSON.stringify({
        wsUrl: daemonInfo.wsUrl,
        apiBaseUrl: `http://127.0.0.1:${daemonInfo.port}`,
        token: daemonInfo.token,
        theme: isDark ? 'dark' : 'light',
      })};`,
      `</script>`,
    ].join('\n');

    return html.replace('</head>', `${bootstrap}\n</head>`);
  }

  dispose(): void {
    this.panel?.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

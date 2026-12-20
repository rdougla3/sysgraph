import crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { DaemonManager } from './daemonManager.js';
import {
  formatCompactPath,
  type ProjectStore,
} from './projectStore.js';

interface SidebarProjectDto {
  path: string;
  name: string;
  compactPath: string;
  isActive: boolean;
}

type SidebarWebviewToHostMsg =
  | { type: 'ready' }
  | { type: 'select_project' }
  | { type: 'clone_sysgraph' }
  | { type: 'open_project'; path: string }
  | { type: 'open_in_browser'; path: string }
  | { type: 'remove_project'; path: string };

export class SysGraphSidebarProvider
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  public static readonly viewType = 'sysgraph.projectsView';

  private view: vscode.WebviewView | null = null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly projectStore: ProjectStore,
    private readonly daemonManager: DaemonManager,
  ) {
    this.disposables.push(
      this.projectStore.onDidChange(() => this.pushState()),
      this.daemonManager.onDidChangeActiveProject(() => this.pushState()),
    );
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
    };

    webviewView.onDidDispose(
      () => {
        if (this.view === webviewView) {
          this.view = null;
        }
      },
      null,
      this.disposables,
    );

    webviewView.webview.onDidReceiveMessage(
      (raw: unknown) => {
        this.handleMessage(raw as SidebarWebviewToHostMsg);
      },
      null,
      this.disposables,
    );

    webviewView.webview.html = this.buildHtml(this.collectProjectsDto());
  }

  private collectProjectsDto(): SidebarProjectDto[] {
    const activePath = this.daemonManager.getActiveProjectPath();
    return this.projectStore.getProjects().map((p) => ({
      path: p.path,
      name: p.name,
      compactPath: formatCompactPath(p.path),
      isActive: p.path === activePath,
    }));
  }

  private pushState(): void {
    if (!this.view) return;
    void this.view.webview.postMessage({
      type: 'state',
      projects: this.collectProjectsDto(),
    });
  }

  private handleMessage(msg: SidebarWebviewToHostMsg | undefined): void {
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'ready': {
        this.pushState();
        break;
      }
      case 'select_project': {
        void vscode.commands.executeCommand('sysgraph.selectProject');
        break;
      }
      case 'clone_sysgraph': {
        void vscode.commands.executeCommand('sysgraph.cloneAndOpenSelf');
        break;
      }
      case 'open_project': {
        if (typeof msg.path === 'string' && msg.path) {
          void vscode.commands.executeCommand('sysgraph.openProject', msg.path);
        }
        break;
      }
      case 'open_in_browser': {
        if (typeof msg.path === 'string' && msg.path) {
          void vscode.commands.executeCommand('sysgraph.openInBrowser', msg.path);
        }
        break;
      }
      case 'remove_project': {
        if (typeof msg.path === 'string' && msg.path) {
          void vscode.commands.executeCommand('sysgraph.removeProject', msg.path);
        }
        break;
      }
    }
  }

  private buildHtml(initialProjects: SidebarProjectDto[]): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const serialized = JSON.stringify(initialProjects).replace(/</g, '\\u003c');

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style nonce="${nonce}">
    *, *::before, *::after {
      box-sizing: border-box;
    }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-sideBar-foreground, var(--vscode-foreground));
      background: transparent;
      user-select: none;
    }
    #app {
      min-height: 100%;
      display: flex;
      flex-direction: column;
    }
    .empty-state {
      flex: 1;
      display: flex;
      flex-direction: column;
      padding: 14px 16px 16px;
      gap: 12px;
    }
    .empty-copy {
      margin: 0;
      line-height: 1.45;
      color: var(--vscode-foreground);
    }
    .empty-tip {
      margin: 0;
      font-size: 12px;
      line-height: 1.45;
      color: var(--vscode-descriptionForeground);
    }
    .empty-footer {
      margin-top: auto;
      padding-top: 14px;
      border-top: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(128, 128, 128, 0.18));
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .footer-hint {
      margin: 0;
      font-size: 11.5px;
      color: var(--vscode-descriptionForeground);
    }
    .vscode-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      width: 100%;
      min-height: 28px;
      padding: 5px 12px;
      border-radius: 2px;
      font-family: inherit;
      font-size: 13px;
      line-height: 1.3;
      cursor: pointer;
      text-align: center;
      border: 1px solid var(--vscode-button-border, transparent);
    }
    .vscode-btn:focus-visible,
    .project-open:focus-visible,
    .icon-btn:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 2px;
    }
    .vscode-btn-primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .vscode-btn-primary:hover {
      background: var(--vscode-button-hoverBackground);
    }
    .vscode-btn-secondary {
      background: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.22));
      color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    }
    .vscode-btn-secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.32));
    }
    .project-list {
      list-style: none;
      margin: 0;
      padding: 4px 0;
      display: flex;
      flex-direction: column;
    }
    .project-row {
      display: flex;
      align-items: center;
      padding: 0 6px 0 0;
    }
    .project-row:hover,
    .project-row:focus-within {
      background: var(--vscode-list-hoverBackground);
    }
    .project-row.is-active {
      background: var(--vscode-list-inactiveSelectionBackground, rgba(96, 165, 250, 0.1));
    }
    .project-open {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 8px 6px 12px;
      border: 0;
      background: transparent;
      color: inherit;
      font-family: inherit;
      font-size: 13px;
      text-align: left;
      cursor: pointer;
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      flex-shrink: 0;
      background: var(--vscode-descriptionForeground);
      opacity: 0.45;
    }
    .is-active .status-dot {
      background: var(--vscode-charts-blue, var(--vscode-textLink-foreground));
      opacity: 1;
    }
    .project-meta {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    .project-name {
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .is-active .project-name {
      font-weight: 600;
    }
    .project-path {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .row-actions {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      opacity: 0;
    }
    .project-row:hover .row-actions,
    .project-row:focus-within .row-actions {
      opacity: 1;
    }
    .icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      padding: 0;
      border: 0;
      border-radius: 3px;
      background: transparent;
      color: var(--vscode-icon-foreground, var(--vscode-foreground));
      cursor: pointer;
    }
    .icon-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.2));
    }
    svg {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
    }
  </style>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    let projects = ${serialized};

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function render() {
      if (!Array.isArray(projects) || projects.length === 0) {
        app.innerHTML = \`
          <div class="empty-state">
            <p class="empty-copy">
              Visualize any project's software architecture, services, databases, and live Git diffs as an interactive GPU graph.
            </p>
            <button type="button" class="vscode-btn vscode-btn-primary" data-action="select_project">
              Select Project for SysGraph
            </button>
            <p class="empty-tip">
              Tip: Right-click any project folder in the Explorer and choose <strong>Open in SysGraph</strong>.
            </p>
            <div class="empty-footer">
              <p class="footer-hint">No project handy? Explore SysGraph itself:</p>
              <button type="button" class="vscode-btn vscode-btn-secondary" data-action="clone_sysgraph">
                Clone &amp; Open SysGraph
              </button>
            </div>
          </div>
        \`;
        return;
      }

      const itemsHtml = projects.map((p) => {
        const ePath = escapeHtml(p.path);
        const eName = escapeHtml(p.name);
        const eDesc = escapeHtml(p.isActive ? 'Active • ' + p.compactPath : p.compactPath);
        return \`
          <li class="project-row \${p.isActive ? 'is-active' : ''}">
            <button
              type="button"
              class="project-open"
              data-action="open_project"
              data-path="\${ePath}"
              title="\${ePath}"
            >
              <span class="status-dot" aria-hidden="true"></span>
              <span class="project-meta">
                <span class="project-name">\${eName}</span>
                <span class="project-path">\${eDesc}</span>
              </span>
            </button>
            <div class="row-actions">
              <button
                type="button"
                class="icon-btn"
                data-action="open_in_browser"
                data-path="\${ePath}"
                title="Open Canvas in External Browser"
                aria-label="Open \${eName} in external browser"
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
                  <circle cx="8" cy="8" r="6"/>
                  <ellipse cx="8" cy="8" rx="2.7" ry="6"/>
                  <line x1="2.2" y1="8" x2="13.8" y2="8"/>
                </svg>
              </button>
              <button
                type="button"
                class="icon-btn"
                data-action="remove_project"
                data-path="\${ePath}"
                title="Remove from SysGraph Projects"
                aria-label="Remove \${eName} from SysGraph projects"
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
                  <line x1="4.5" y1="4.5" x2="11.5" y2="11.5"/>
                  <line x1="11.5" y1="4.5" x2="4.5" y2="11.5"/>
                </svg>
              </button>
            </div>
          </li>
        \`;
      }).join('');

      app.innerHTML = \`<ul class="project-list">\${itemsHtml}</ul>\`;
    }

    document.addEventListener('click', (ev) => {
      const btn = ev.target instanceof Element ? ev.target.closest('button[data-action]') : null;
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      const targetPath = btn.getAttribute('data-path') || '';
      if (action === 'select_project') {
        vscode.postMessage({ type: 'select_project' });
      } else if (action === 'clone_sysgraph') {
        vscode.postMessage({ type: 'clone_sysgraph' });
      } else if (action === 'open_project' && targetPath) {
        vscode.postMessage({ type: 'open_project', path: targetPath });
      } else if (action === 'open_in_browser' && targetPath) {
        vscode.postMessage({ type: 'open_in_browser', path: targetPath });
      } else if (action === 'remove_project' && targetPath) {
        vscode.postMessage({ type: 'remove_project', path: targetPath });
      }
    });

    window.addEventListener('message', (ev) => {
      const data = ev.data;
      if (data && data.type === 'state' && Array.isArray(data.projects)) {
        projects = data.projects;
        render();
      }
    });

    render();
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

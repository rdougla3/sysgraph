import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import type { DaemonManager } from './daemonManager.js';

export function buildUniversalMcpServerEntry(extensionPath: string): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  return {
    command: 'node',
    args: [path.join(extensionPath, 'dist', 'mcp-cli.cjs'), 'mcp'],
    env: {
      SYSGRAPH_WASMS_DIR: path.join(extensionPath, 'dist', 'wasms'),
    },
  };
}

/**
 * Registers SysGraph with VS Code's native `vscode.lm.registerMcpServerDefinitionProvider` API
 * when running in an IDE version that supports zero-config extension MCP servers.
 */
export function tryRegisterNativeVsCodeMcpProvider(
  context: vscode.ExtensionContext,
  daemonManager: DaemonManager,
): void {
  const lmNs = (vscode as unknown as { lm?: Record<string, unknown> }).lm;
  const registerFn = lmNs?.registerMcpServerDefinitionProvider;
  const StdioCtor = (
    vscode as unknown as {
      McpStdioServerDefinition?: new (
        label: string,
        command: string,
        args?: string[],
        env?: Record<string, string | number | null>,
        version?: string,
      ) => unknown;
    }
  ).McpStdioServerDefinition;

  if (typeof registerFn !== 'function' || typeof StdioCtor !== 'function') {
    return;
  }

  try {
    const changeEmitter = new vscode.EventEmitter<void>();
    context.subscriptions.push(
      changeEmitter,
      daemonManager.onDidChangeActiveProject(() => changeEmitter.fire()),
    );

    const provider = {
      onDidChangeMcpServerDefinitions: changeEmitter.event,
      provideMcpServerDefinitions: () => {
        const activeProject = daemonManager.getActiveProjectPath();
        const entry = buildUniversalMcpServerEntry(context.extensionPath);
        const args = activeProject ? [...entry.args, activeProject] : entry.args;
        return [
          new StdioCtor('SysGraph Architecture', entry.command, args, entry.env, '0.1.0'),
        ];
      },
    };

    const disposable = (
      registerFn as (id: string, p: unknown) => vscode.Disposable
    ).call(lmNs, 'sysgraph.mcpProvider', provider);
    context.subscriptions.push(disposable);
  } catch {
    // Host does not support this proposed/stable LM MCP signature; 1-click configurator remains available
  }
}

export async function runConfigureMcpInteractive(
  extensionPath: string,
  daemonManager: DaemonManager,
): Promise<void> {
  const entry = buildUniversalMcpServerEntry(extensionPath);
  const activeProject = daemonManager.getActiveProjectPath();
  const antigravityConfigPath = path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'mcp_config.json',
  );
  const cursorGlobalPath = path.join(os.homedir(), '.cursor', 'mcp.json');

  interface McpOptionItem extends vscode.QuickPickItem {
    action: 'copy_universal' | 'copy_pinned' | 'install_antigravity' | 'install_cursor' | 'install_workspace';
  }

  const options: McpOptionItem[] = [
    {
      label: '$(copy) Copy Universal MCP Configuration to Clipboard',
      description: 'Recommended — automatically tracks whichever project is active in SysGraph',
      action: 'copy_universal',
    },
  ];

  if (activeProject) {
    options.push({
      label: `$(pin) Copy Project-Pinned MCP Configuration (${path.basename(activeProject)})`,
      description: activeProject,
      action: 'copy_pinned',
    });
  }

  options.push(
    {
      label: '$(plug) Install / Update in Antigravity MCP Config',
      description: '~/.gemini/antigravity/mcp_config.json',
      action: 'install_antigravity',
    },
    {
      label: '$(plug) Install / Update in Cursor Global MCP Config',
      description: '~/.cursor/mcp.json',
      action: 'install_cursor',
    },
  );

  const wsFolder = activeProject ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (wsFolder) {
    options.push({
      label: '$(file-code) Write Workspace .mcp.json',
      description: path.join(wsFolder, '.mcp.json'),
      action: 'install_workspace',
    });
  }

  const picked = await vscode.window.showQuickPick(options, {
    title: 'Configure SysGraph 3-Way MCP Server for Your AI Agent',
    placeHolder: 'Choose how to connect your coding agent to SysGraph',
  });
  if (!picked) return;

  if (picked.action === 'copy_universal') {
    const snippet = JSON.stringify({ mcpServers: { sysgraph: entry } }, null, 2);
    await vscode.env.clipboard.writeText(snippet);
    void vscode.window.showInformationMessage(
      'Copied universal SysGraph MCP configuration to clipboard.',
    );
    return;
  }

  if (picked.action === 'copy_pinned' && activeProject) {
    const pinned = { ...entry, args: [...entry.args, activeProject] };
    const snippet = JSON.stringify({ mcpServers: { sysgraph: pinned } }, null, 2);
    await vscode.env.clipboard.writeText(snippet);
    void vscode.window.showInformationMessage(
      `Copied SysGraph MCP configuration for "${path.basename(activeProject)}" to clipboard.`,
    );
    return;
  }

  if (picked.action === 'install_antigravity') {
    await upsertMcpConfigJson(antigravityConfigPath, entry);
    void vscode.window.showInformationMessage(
      `Updated SysGraph MCP server in ${antigravityConfigPath}`,
    );
    return;
  }

  if (picked.action === 'install_cursor') {
    await upsertMcpConfigJson(cursorGlobalPath, entry);
    void vscode.window.showInformationMessage(
      `Updated SysGraph MCP server in ${cursorGlobalPath}`,
    );
    return;
  }

  if (picked.action === 'install_workspace' && wsFolder) {
    const targetFile = path.join(wsFolder, '.mcp.json');
    const pinned = { ...entry, args: [...entry.args, wsFolder] };
    await upsertMcpConfigJson(targetFile, pinned);
    void vscode.window.showInformationMessage(`Wrote SysGraph MCP configuration to ${targetFile}`);
  }
}

async function upsertMcpConfigJson(
  configPath: string,
  serverEntry: { command: string; args: string[]; env: Record<string, string> },
): Promise<void> {
  let doc: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      doc = parsed as Record<string, unknown>;
    }
  } catch {
    // File does not exist yet
  }

  const existingServers =
    doc.mcpServers && typeof doc.mcpServers === 'object'
      ? (doc.mcpServers as Record<string, unknown>)
      : {};
  doc.mcpServers = {
    ...existingServers,
    sysgraph: serverEntry,
  };

  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

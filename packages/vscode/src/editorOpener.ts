import * as vscode from 'vscode';
import {
  resolveWorkspaceTargetPath,
  type ResolvedFileTarget,
} from '@sysgraph/engine';

export async function openResolvedTargetInVsCode(
  target: Pick<ResolvedFileTarget, 'absPath' | 'line' | 'isDirectory'>,
): Promise<void> {
  const uri = vscode.Uri.file(target.absPath);

  if (target.isDirectory) {
    try {
      await vscode.commands.executeCommand('revealInExplorer', uri);
    } catch {
      void vscode.window.showInformationMessage(`SysGraph directory: ${target.absPath}`);
    }
    return;
  }

  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    const lineZeroIndexed = Math.max(0, (target.line ?? 1) - 1);
    const pos = new vscode.Position(lineZeroIndexed, 0);
    const selection = new vscode.Selection(pos, pos);

    // If the user only has one editor group (full-window mode), open as a full tab in Active;
    // if the user intentionally split editor groups, open in the non-active code group.
    const groups = vscode.window.tabGroups?.all ?? [];
    const activeCol = vscode.window.tabGroups?.activeTabGroup?.viewColumn;
    const otherGroup = groups.find((g) => g.viewColumn !== activeCol);
    const targetColumn = otherGroup?.viewColumn ?? vscode.ViewColumn.Active;

    await vscode.window.showTextDocument(doc, {
      viewColumn: targetColumn,
      selection,
      preview: false,
    });
  } catch (err) {
    void vscode.window.showWarningMessage(
      `SysGraph could not open file: ${err instanceof Error ? err.message : target.absPath}`,
    );
  }
}

export async function resolveAndOpenInVsCode(
  rootPaths: string[],
  req: { filePath: string; absPath?: string; repoId?: string; line?: number },
): Promise<void> {
  const resolved = resolveWorkspaceTargetPath(rootPaths, req);
  if (!resolved) {
    void vscode.window.showWarningMessage(`SysGraph could not locate "${req.filePath}".`);
    return;
  }
  await openResolvedTargetInVsCode({
    absPath: resolved.absPath,
    isDirectory: resolved.isDirectory,
    line: req.line,
  });
}

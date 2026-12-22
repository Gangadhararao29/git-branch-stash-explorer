import * as path from 'path';
import * as vscode from 'vscode';
import { RepositoryManager } from '../core/repositoryManager';
import { classifyGitError, rawErrorMessage } from '../git/gitErrors';

export function runWithProgress<T>(
  title: string,
  task: (progress: vscode.Progress<{ message?: string; increment?: number }>) => Promise<T>
): Thenable<T> {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: false },
    task
  );
}

export function messageOf(error: unknown): string {
  return rawErrorMessage(error);
}

export function showGitError(prefix: string, error: unknown): Thenable<string | undefined> {
  const classified = classifyGitError(error);
  const fullMessage = prefix ? `${prefix}: ${classified.message}` : classified.message;
  return classified.isWarning
    ? vscode.window.showWarningMessage(fullMessage)
    : vscode.window.showErrorMessage(fullMessage);
}

export function contextItems<T>(argument: T | undefined, selection: readonly T[], key: (item: T) => string): T[] {
  if (argument !== undefined && !selection.some((item) => key(item) === key(argument))) {
    return [argument];
  }
  const seen = new Set<string>();
  return selection.filter((item) => {
    const id = key(item);
    if (seen.has(id)) { return false; }
    seen.add(id);
    return true;
  });
}

export async function chooseRepository(
  repositoryManager: RepositoryManager,
  placeHolder: string
): Promise<string | undefined> {
  const roots = repositoryManager.getRepositoryPaths();
  if (roots.length === 0) {
    await vscode.window.showInformationMessage('No Git repositories are open.');
    return undefined;
  }
  if (roots.length === 1) { return roots[0]; }
  const choice = await vscode.window.showQuickPick(
    roots.map((value) => ({
      label: path.basename(value) || value,
      description: value,
      value
    })),
    { placeHolder }
  );
  return choice?.value;
}

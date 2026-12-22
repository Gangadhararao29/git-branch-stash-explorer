import * as path from 'path';
import * as vscode from 'vscode';
import { RepositoryManager } from '../core/repositoryManager';
import { Stash, StashDropError, StashService } from '../git/stashService';
import { StashTreeItem, StashTreeProvider } from '../providers/stashTreeProvider';
import { StashItem } from '../providers/treeItems';
import { chooseRepository, contextItems, messageOf, runWithProgress, showGitError } from './commandHelpers';

export interface StashCommandDependencies {
  readonly repositoryManager: RepositoryManager;
  readonly stashService: StashService;
  readonly stashProvider: StashTreeProvider;
  readonly stashView: vscode.TreeView<StashTreeItem>;
}

export function registerStashCommands(deps: StashCommandDependencies): vscode.Disposable[] {
  const { repositoryManager, stashService, stashProvider, stashView } = deps;

  const stashItems = (argument: unknown, selection: readonly unknown[]) => contextItems(
    argument instanceof StashItem ? argument : undefined,
    selection.filter((item): item is StashItem => item instanceof StashItem),
    (item) => `${item.repositoryPath}\0${item.stash.hash}`
  );

  const selectedStash = (argument: unknown, selection: readonly unknown[]): StashItem | undefined => {
    if (argument instanceof StashItem) { return argument; }
    const items = stashItems(undefined, selection);
    return items.length === 1 ? items[0] : undefined;
  };

  const setStashFilter = async (value: string) => {
    stashProvider.setFilter(value);
    const filter = stashProvider.filter;
    stashView.message = filter ? `Filter: ${filter}` : undefined;
    await vscode.commands.executeCommand('setContext', 'branchStashExplorer.stashFilterActive', Boolean(filter));
  };

  async function runStashOperation(item: StashItem, operation: 'apply' | 'pop'): Promise<void> {
    try {
      await runWithProgress(
        `${operation === 'apply' ? 'Applying' : 'Popping'} ${item.stash.ref}...`,
        () => stashService[operation](item.repositoryPath, item.stash)
      );
    } catch (error) {
      await showGitError(`Could not ${operation} ${item.stash.ref}`, error);
    }
    stashService.invalidate(item.repositoryPath);
    stashProvider.refresh();
  }

  async function deleteStashes(items: StashItem[]): Promise<void> {
    if (items.length === 0) {
      await vscode.window.showInformationMessage('Select one or more stashes to delete.');
      return;
    }
    const names = items.map((item) => `${path.basename(item.repositoryPath)}: ${item.stash.ref} ${item.stash.message}`);
    const answer = await vscode.window.showWarningMessage(
      `Delete ${items.length} selected stash(es)?\n${names.join('\n')}`,
      { modal: true },
      'Delete'
    );
    if (answer !== 'Delete') { return; }

    const groups = new Map<string, Stash[]>();
    for (const item of items) {
      const values = groups.get(item.repositoryPath) ?? [];
      values.push(item.stash);
      groups.set(item.repositoryPath, values);
    }
    const failures: string[] = [];
    let succeeded = 0;
    await runWithProgress(`Deleting ${items.length} stash(es)...`, async (progress) => {
      let processedGroups = 0;
      for (const [root, stashes] of groups) {
        const repoName = path.basename(root) || root;
        progress.report({
          message: `${++processedGroups}/${groups.size}: ${repoName}`,
          increment: 100 / groups.size
        });
        try {
          succeeded += await stashService.dropMany(root, stashes);
        } catch (error) {
          failures.push(`${repoName}: ${messageOf(error)}`);
          if (error instanceof StashDropError) {
            succeeded += error.deleted;
          }
        }
      }
    });
    stashProvider.refresh();
    const summary = `${succeeded} stash(es) deleted; ${failures.length} repository group(s) failed.`;
    if (failures.length) {
      await vscode.window.showWarningMessage(`${summary} ${failures.join(' | ')}`);
    } else {
      await vscode.window.showInformationMessage(summary);
    }
  }

  async function viewStashChanges(item: StashItem): Promise<void> {
    const repository = repositoryManager.getRepository(item.repositoryPath);
    let nativeFailure: unknown;
    try {
      const commands = await vscode.commands.getCommands(true);
      if (repository && commands.includes('git.repositories.stashView')) {
        const stashes = await stashService.list(item.repositoryPath);
        const stash = stashes.find((candidate) => candidate.hash === item.stash.hash);
        if (!stash) { throw new Error(`${item.stash.ref} no longer exists.`); }
        await vscode.commands.executeCommand('git.repositories.stashView', repository.rootUri, {
          id: stash.ref,
          name: stash.message
        });
        return;
      }
    } catch (error) {
      nativeFailure = error;
    }

    const fallbackReason = nativeFailure
      ? `The built-in stash viewer failed: ${messageOf(nativeFailure)}`
      : 'The built-in stash viewer is unavailable in this VS Code version.';
    void vscode.window.showWarningMessage(`${fallbackReason} Showing a read-only patch instead.`);
    try {
      const diff = await stashService.show(item.repositoryPath, item.stash);
      if (!diff.trim()) {
        await vscode.window.showInformationMessage(`${item.stash.ref} contains no tracked or untracked file changes.`);
        return;
      }
      const document = await vscode.workspace.openTextDocument({ language: 'diff', content: diff });
      await vscode.window.showTextDocument(document, { preview: true });
    } catch (error) {
      await vscode.window.showErrorMessage(`Could not inspect stash: ${messageOf(error)}`);
    }
  }

  return [
    vscode.commands.registerCommand('branchStashExplorer.createStash', async () => {
      const root = await chooseRepository(repositoryManager, 'Choose a repository to stash changes in');
      if (!root) { return; }
      const mode = await vscode.window.showQuickPick(
        [
          {
            label: 'Stash Tracked Changes',
            description: 'Save modified tracked files only',
            includeUntracked: false
          },
          {
            label: 'Stash Including Untracked',
            description: 'Save modified tracked files and untracked files',
            includeUntracked: true
          }
        ],
        { placeHolder: `Choose stash scope for ${path.basename(root) || root}` }
      );
      if (!mode) { return; }
      const message = await vscode.window.showInputBox({
        prompt: 'Optional stash message',
        placeHolder: 'Leave empty to use the default Git stash message'
      });
      if (message === undefined) { return; }
      try {
        const created = await runWithProgress(
          'Creating stash...',
          () => stashService.create(root, { message, includeUntracked: mode.includeUntracked })
        );
        if (!created) {
          await vscode.window.showInformationMessage('No local changes to save.');
        } else {
          await vscode.window.showInformationMessage('Created stash.');
        }
      } catch (error) {
        await showGitError('Could not create stash', error);
      } finally {
        stashService.invalidate(root);
        stashProvider.refresh();
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.refreshStashes', () => {
      stashService.invalidate();
      stashProvider.refresh();
    }),
    vscode.commands.registerCommand('branchStashExplorer.filterStashes', async () => {
      const filter = await vscode.window.showInputBox({
        prompt: 'Filter stashes by message or branch',
        placeHolder: 'Leave empty to show all stashes',
        value: stashProvider.filter
      });
      if (filter !== undefined) { await setStashFilter(filter); }
    }),
    vscode.commands.registerCommand('branchStashExplorer.clearStashFilter', () => setStashFilter('')),
    vscode.commands.registerCommand('branchStashExplorer.applyStash', async (argument: unknown) => {
      const item = selectedStash(argument, stashView.selection);
      if (item) { await runStashOperation(item, 'apply'); }
    }),
    vscode.commands.registerCommand('branchStashExplorer.popStash', async (argument: unknown) => {
      const item = selectedStash(argument, stashView.selection);
      if (item) { await runStashOperation(item, 'pop'); }
    }),
    vscode.commands.registerCommand('branchStashExplorer.deleteStash', async (argument: unknown) => {
      const item = selectedStash(argument, stashView.selection);
      if (item) { await deleteStashes([item]); }
    }),
    vscode.commands.registerCommand('branchStashExplorer.deleteSelectedStashes', async (argument: unknown, selection?: readonly unknown[]) => {
      await deleteStashes(stashItems(argument, selection ?? stashView.selection));
    }),
    vscode.commands.registerCommand('branchStashExplorer.viewStashChanges', async (argument: unknown) => {
      const item = selectedStash(argument, stashView.selection);
      if (item) { await viewStashChanges(item); }
    })
  ];
}

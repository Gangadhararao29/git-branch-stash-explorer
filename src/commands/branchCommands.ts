import * as path from 'path';
import * as vscode from 'vscode';
import { RepositoryManager } from '../core/repositoryManager';
import { AheadBehind, BranchService, PullResult } from '../git/branchService';
import { GitApi, GitChangeStatus } from '../git/gitApi';
import { BranchTreeItem, BranchTreeProvider } from '../providers/branchTreeProvider';
import { BranchItem } from '../providers/treeItems';
import { chooseRepository, contextItems, messageOf, runWithProgress, showGitError } from './commandHelpers';

export interface BranchCommandDependencies {
  readonly gitApi: GitApi;
  readonly repositoryManager: RepositoryManager;
  readonly branchService: BranchService;
  readonly branchProvider: BranchTreeProvider;
  readonly branchView: vscode.TreeView<BranchTreeItem>;
  readonly updateViews: (repositoryPath?: string) => void;
}

const DOUBLE_CLICK_WINDOW_MS = 500;

export function registerBranchCommands(deps: BranchCommandDependencies): vscode.Disposable[] {
  const { gitApi, repositoryManager, branchService, branchProvider, branchView, updateViews } = deps;
  let lastBranchClick: { key: string; time: number } | undefined;

  const branchKey = (item: BranchItem) => `${item.repositoryPath}\0${item.branch.isRemote}\0${item.branch.name}`;
  const branchItems = (argument: unknown, selection: readonly unknown[]) => contextItems(
    argument instanceof BranchItem ? argument : undefined,
    selection.filter((item): item is BranchItem => item instanceof BranchItem),
    branchKey
  );
  const selectedBranch = (argument: unknown, selection: readonly unknown[]): BranchItem | undefined => {
    if (argument instanceof BranchItem) { return argument; }
    const items = branchItems(undefined, selection);
    return items.length === 1 ? items[0] : undefined;
  };

  const setBranchFilter = async (value: string) => {
    branchProvider.setFilter(value);
    const filter = branchProvider.filter;
    branchView.message = filter ? `Filter: ${filter}` : undefined;
    await vscode.commands.executeCommand('setContext', 'branchStashExplorer.branchFilterActive', Boolean(filter));
  };

  async function mergeOrRebase(item: BranchItem, operation: 'merge' | 'rebase'): Promise<void> {
    const action = operation === 'merge' ? 'Merge' : 'Rebase';
    let current: string;
    try {
      current = await branchService.currentBranch(item.repositoryPath);
    } catch (error) {
      await vscode.window.showErrorMessage(messageOf(error));
      return;
    }
    if (!item.branch.isRemote && item.branch.name === current) {
      await vscode.window.showErrorMessage(`Cannot ${operation} the current branch onto itself.`);
      return;
    }
    const direction = operation === 'merge'
      ? `Merge "${item.branch.name}" into current branch "${current}"`
      : `Rebase current branch "${current}" onto "${item.branch.name}"`;
    const confirmation = await vscode.window.showWarningMessage(
      `${direction} in ${path.basename(item.repositoryPath)}?`,
      { modal: true },
      action
    );
    if (confirmation !== action) { return; }

    try {
      await runWithProgress(
        operation === 'merge'
          ? `Merging "${item.branch.name}" into "${current}"...`
          : `Rebasing "${current}" onto "${item.branch.name}"...`,
        () => branchService[operation](item.repositoryPath, item.branch, current)
      );
      await vscode.window.showInformationMessage(`${operation === 'merge' ? 'Merged' : 'Rebased'} successfully.`);
    } catch (error) {
      const details = messageOf(error);
      if (/conflict|could not apply|unmerged|would be overwritten|merge_head|rebase-merge|rebase-apply|already a rebase/i.test(details)) {
        await vscode.window.showWarningMessage(
          `${action} stopped: ${details} No automatic abort or reset was run; resolve the state manually.`
        );
      } else {
        await showGitError(`${action} failed in ${path.basename(item.repositoryPath)}`, error);
      }
    } finally {
      updateViews(item.repositoryPath);
    }
  }

  async function deleteBranches(items: BranchItem[], force: boolean): Promise<void> {
    const eligible = items.filter((item) => !item.branch.isRemote && !item.branch.isCurrent);
    const skippedItems = items.filter((item) => item.branch.isRemote || item.branch.isCurrent);
    const skipped = skippedItems.length;
    if (eligible.length === 0) {
      await vscode.window.showInformationMessage('No eligible local branches are selected.');
      return;
    }

    const aheadBehindByRepo = new Map<string, ReadonlyMap<string, AheadBehind>>();
    const repoPaths = [...new Set(eligible.map((item) => item.repositoryPath))];
    await Promise.all(repoPaths.map(async (repoPath) => {
      try {
        aheadBehindByRepo.set(repoPath, await branchService.getAheadBehind(repoPath));
      } catch {
        // Ahead/behind counts are optional metadata in confirmation dialogs.
      }
    }));

    const details = eligible.map((item) => {
      const repoName = path.basename(item.repositoryPath) || item.repositoryPath;
      const counts = item.aheadBehind ?? aheadBehindByRepo.get(item.repositoryPath)?.get(item.branch.name);
      const statusParts = [
        item.branch.isCurrent ? 'current' : 'non-current',
        item.branch.upstream ? `upstream: ${item.branch.upstream}` : 'no upstream',
        counts ? `↑${counts.ahead} ↓${counts.behind}` : ''
      ].filter(Boolean);
      return `• ${repoName} — ${item.branch.name} (${statusParts.join(', ')})`;
    });
    const skippedSummary = skipped > 0
      ? `\nSkipped ${skipped} branch(es): ${skippedItems.map((item) => `${path.basename(item.repositoryPath) || item.repositoryPath}: ${item.branch.name} (${item.branch.isCurrent ? 'current' : 'remote'})`).join(', ')}`
      : '';
    const title = force
      ? `Force delete ${eligible.length} selected branch(es)?`
      : `Delete ${eligible.length} selected branch(es)?`;
    const answer = await vscode.window.showWarningMessage(
      `${title}\n${details.join('\n')}${skippedSummary}`,
      { modal: true },
      force ? 'Force Delete' : 'Delete'
    );
    if (answer !== (force ? 'Force Delete' : 'Delete')) { return; }

    const failures: string[] = [];
    let succeeded = 0;
    await runWithProgress(
      force ? `Force deleting ${eligible.length} branch(es)...` : `Deleting ${eligible.length} branch(es)...`,
      async (progress) => {
        for (let index = 0; index < eligible.length; index++) {
          const item = eligible[index];
          const repoName = path.basename(item.repositoryPath) || item.repositoryPath;
          progress.report({
            message: `${index + 1}/${eligible.length}: ${repoName} / ${item.branch.name}`,
            increment: 100 / eligible.length
          });
          try {
            await branchService.delete(item.repositoryPath, item.branch, force);
            succeeded++;
          } catch (error) {
            failures.push(`${repoName} / ${item.branch.name}: ${messageOf(error)}`);
          }
        }
      }
    );
    updateViews();
    const summary = `${succeeded} branch(es) deleted; ${skipped} skipped; ${failures.length} failed.`;
    if (failures.length) {
      await vscode.window.showWarningMessage(`${summary}\n${failures.join('\n')}`);
    } else {
      await vscode.window.showInformationMessage(summary);
    }
  }

  return [
    vscode.commands.registerCommand('branchStashExplorer.handleBranchClick', async (argument: unknown) => {
      if (!(argument instanceof BranchItem)) { return; }
      const key = branchKey(argument);
      const openMode = vscode.workspace.getConfiguration('workbench').get<string>('list.openMode');
      const now = Date.now();
      const isDoubleClick = openMode === 'doubleClick'
        || (lastBranchClick !== undefined
          && lastBranchClick.key === key
          && now - lastBranchClick.time <= DOUBLE_CLICK_WINDOW_MS);
      if (!isDoubleClick) {
        lastBranchClick = { key, time: now };
        return;
      }
      lastBranchClick = undefined;
      if (argument.branch.isCurrent) { return; }
      await vscode.commands.executeCommand('branchStashExplorer.checkoutBranch', argument);
    }),
    vscode.commands.registerCommand('branchStashExplorer.refreshBranches', () => {
      branchService.invalidate();
      branchProvider.refresh();
    }),
    vscode.commands.registerCommand('branchStashExplorer.filterBranches', async () => {
      const filter = await vscode.window.showInputBox({
        prompt: 'Filter local and remote branch names',
        placeHolder: 'Leave empty to show all branches',
        value: branchProvider.filter
      });
      if (filter !== undefined) { await setBranchFilter(filter); }
    }),
    vscode.commands.registerCommand('branchStashExplorer.clearBranchFilter', () => setBranchFilter('')),
    vscode.commands.registerCommand('branchStashExplorer.fetchRepository', async () => {
      const root = await chooseRepository(repositoryManager, 'Choose a repository to fetch');
      if (!root) { return; }
      const repoName = path.basename(root) || root;
      try {
        await runWithProgress(`Fetching remotes for ${repoName}...`, () => branchService.fetchRepository(root));
        await vscode.window.showInformationMessage(`Fetched all configured remotes for ${repoName}.`);
      } catch (error) {
        await showGitError(`Repository fetch failed for ${repoName}`, error);
      } finally {
        updateViews(root);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.createBranch', async (argument?: unknown) => {
      const targetItem = argument instanceof BranchItem ? argument : undefined;
      const root = targetItem?.repositoryPath ?? await chooseRepository(repositoryManager, 'Choose a repository to create a branch in');
      if (!root) { return; }
      let startRef: string | undefined = targetItem?.branch.name;
      if (!startRef) {
        try {
          startRef = await branchService.currentBranch(root);
        } catch {
          startRef = 'HEAD';
        }
      }
      const name = await vscode.window.showInputBox({
        prompt: `New local branch name (starting from "${startRef}")`,
        placeHolder: 'e.g. feature/my-branch',
        validateInput: async (value) => {
          const trimmed = value.trim();
          if (!trimmed) { return 'Branch name cannot be empty.'; }
          const valid = await branchService.validateBranchName(root, trimmed);
          return valid ? undefined : `"${trimmed}" is not a valid Git branch name.`;
        }
      });
      if (!name) { return; }
      try {
        await branchService.create(root, name.trim(), targetItem?.branch.name);
        updateViews(root);
      } catch (error) {
        await showGitError('Could not create branch', error);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.createBranchFrom', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select a branch to create a new branch from.');
        return;
      }
      await vscode.commands.executeCommand('branchStashExplorer.createBranch', item);
    }),
    vscode.commands.registerCommand('branchStashExplorer.quickCheckout', async () => {
      const root = await chooseRepository(repositoryManager, 'Choose a repository to checkout a branch in');
      if (!root) { return; }
      try {
        const branches = await branchService.list(root);
        if (branches.length === 0) {
          await vscode.window.showInformationMessage('No branches found in this repository.');
          return;
        }
        const picks = branches.map((branch) => {
          const icon = branch.isCurrent ? '$(check) ' : branch.isRemote ? '$(cloud) ' : '$(git-branch) ';
          const kind = branch.isRemote ? 'remote' : branch.isCurrent ? 'current' : 'local';
          const upstream = branch.upstream ? `→ ${branch.upstream}` : '';
          return {
            label: `${icon}${branch.name}`,
            description: [kind, upstream].filter(Boolean).join(' · '),
            branch
          };
        });
        const picked = await vscode.window.showQuickPick(picks, {
          placeHolder: `Select a branch to checkout in ${path.basename(root) || root}`,
          matchOnDescription: true
        });
        if (!picked) { return; }
        if (picked.branch.isCurrent) {
          await vscode.window.showInformationMessage(`"${picked.branch.name}" is already checked out.`);
          return;
        }
        await runWithProgress(
          `Checking out ${picked.branch.name}...`,
          () => branchService.checkout(root, picked.branch)
        );
        updateViews(root);
      } catch (error) {
        await showGitError('Quick Checkout failed', error);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.pruneRemotes', async () => {
      const root = await chooseRepository(repositoryManager, 'Choose a repository to prune stale remote branches in');
      if (!root) { return; }
      const repoName = path.basename(root) || root;
      const answer = await vscode.window.showWarningMessage(
        `Prune stale remote-tracking branches in "${repoName}"? Local branches will not be deleted.`,
        { modal: true },
        'Prune'
      );
      if (answer !== 'Prune') { return; }
      try {
        await runWithProgress(`Pruning stale remote branches in ${repoName}...`, () => branchService.pruneRemotes(root));
        await vscode.window.showInformationMessage(`Pruned stale remote-tracking branches in ${repoName}.`);
      } catch (error) {
        await showGitError(`Prune failed for ${repoName}`, error);
      } finally {
        updateViews(root);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.checkoutBranch', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select one branch to check out.');
        return;
      }
      try {
        await runWithProgress(`Checking out ${item.branch.name}...`, () => branchService.checkout(item.repositoryPath, item.branch));
        updateViews(item.repositoryPath);
      } catch (error) {
        await showGitError(`Could not checkout ${item.branch.name}`, error);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.fetchBranch', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select one branch to fetch its remote.');
        return;
      }
      try {
        await runWithProgress(`Fetching remote updates for ${item.branch.name}...`, () => branchService.fetch(item.repositoryPath, item.branch));
        await vscode.window.showInformationMessage(`Fetched remote updates for ${item.branch.name}.`);
      } catch (error) {
        await showGitError(`Fetch failed for ${item.branch.name}`, error);
      } finally {
        updateViews(item.repositoryPath);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.pullBranch', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select a local branch with an upstream to pull.');
        return;
      }
      if (item.branch.isRemote || !item.branch.upstream) {
        await vscode.window.showInformationMessage('Pull Latest is available only for local branches with a configured upstream.');
        return;
      }
      try {
        const result: PullResult = await runWithProgress(
          `Pulling latest for ${item.branch.name}...`,
          () => branchService.pull(item.repositoryPath, item.branch)
        );
        const statusMessage = result === 'up-to-date'
          ? `${item.branch.name} is already up to date.`
          : result === 'ahead'
            ? `${item.branch.name} is ahead of its upstream; no fast-forward updates to pull.`
            : `Pulled updates for ${item.branch.name}.`;
        await vscode.window.showInformationMessage(statusMessage);
      } catch (error) {
        await showGitError(`Pull Latest failed for ${item.branch.name}`, error);
      } finally {
        updateViews(item.repositoryPath);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.mergeBranch', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select one target branch to merge into the current branch.');
        return;
      }
      await mergeOrRebase(item, 'merge');
    }),
    vscode.commands.registerCommand('branchStashExplorer.rebaseBranch', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select one base branch to rebase the current branch onto.');
        return;
      }
      await mergeOrRebase(item, 'rebase');
    }),
    vscode.commands.registerCommand('branchStashExplorer.compareBranch', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select one branch to compare with the current branch.');
        return;
      }
      try {
        const repository = repositoryManager.getRepository(item.repositoryPath);
        const commands = await vscode.commands.getCommands();
        if (repository && commands.includes('_workbench.openMultiDiffEditor')) {
          const refs = await branchService.getComparisonRefs(item.repositoryPath, item.branch);
          const changes = await repository.diffBetween(refs.base, refs.target);
          if (changes.length === 0) {
            void vscode.window.showInformationMessage(`No differences between the current branch and ${item.branch.name}.`);
            return;
          }
          const resources = changes.map((change) => ({
            originalUri: change.status === GitChangeStatus.IndexAdded
              ? undefined
              : gitApi.toGitUri(change.status === GitChangeStatus.IndexRenamed ? change.originalUri : change.uri, refs.base),
            modifiedUri: change.status === GitChangeStatus.Deleted
              ? undefined
              : gitApi.toGitUri(change.uri, refs.target)
          }));
          await vscode.commands.executeCommand('_workbench.openMultiDiffEditor', {
            multiDiffSourceUri: vscode.Uri.from({
              scheme: 'git-ref-compare',
              path: `${repository.rootUri.path}/${refs.base}..${refs.target}`
            }),
            title: `${refs.current} ... ${item.branch.name}`,
            resources
          });
          return;
        }
        void vscode.window.showWarningMessage('The native multi-file diff viewer is unavailable. Showing a read-only patch instead.');
        const diff = await branchService.compareWithCurrent(item.repositoryPath, item.branch);
        if (!diff) {
          await vscode.window.showInformationMessage(`No differences between the current branch and ${item.branch.name}.`);
          return;
        }
        const document = await vscode.workspace.openTextDocument({ language: 'diff', content: diff });
        await vscode.window.showTextDocument(document, { preview: true });
      } catch (error) {
        await vscode.window.showErrorMessage(`Could not compare with ${item.branch.name}: ${messageOf(error)}`);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.renameBranch', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select one local branch to rename.');
        return;
      }
      if (item.branch.isRemote) {
        await vscode.window.showErrorMessage('Remote branches cannot be renamed.');
        return;
      }
      const newName = await vscode.window.showInputBox({
        prompt: `Rename local branch "${item.branch.name}"`,
        value: item.branch.name
      });
      if (!newName || newName === item.branch.name) { return; }
      try {
        await branchService.rename(item.repositoryPath, item.branch, newName);
        updateViews(item.repositoryPath);
        await vscode.window.showInformationMessage(`Renamed branch to ${newName}.`);
      } catch (error) {
        await showGitError(`Could not rename ${item.branch.name}`, error);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.deleteBranch', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select one local branch to delete.');
        return;
      }
      if (item.branch.isRemote || item.branch.isCurrent) {
        await vscode.window.showErrorMessage('Remote branches and the currently checked-out branch cannot be deleted.');
        return;
      }
      const answer = await vscode.window.showWarningMessage(
        `Delete local branch "${item.branch.name}"? Unmerged changes are protected.`,
        { modal: true },
        'Delete'
      );
      if (answer !== 'Delete') { return; }
      try {
        await branchService.delete(item.repositoryPath, item.branch, false);
        updateViews(item.repositoryPath);
        await vscode.window.showInformationMessage(`Deleted branch ${item.branch.name}.`);
      } catch (error) {
        await showGitError(`Could not delete ${item.branch.name}`, error);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.deleteSelectedBranches', async (argument: unknown, selection?: readonly unknown[]) => {
      await deleteBranches(branchItems(argument, selection ?? branchView.selection), false);
    }),
    vscode.commands.registerCommand('branchStashExplorer.forceDeleteBranch', async (argument: unknown, selection?: readonly unknown[]) => {
      await deleteBranches(branchItems(argument, selection ?? branchView.selection), true);
    }),
    vscode.commands.registerCommand('branchStashExplorer.copyBranchName', async (argument: unknown) => {
      const item = selectedBranch(argument, branchView.selection);
      if (!item) {
        await vscode.window.showInformationMessage('Select one branch to copy its name.');
        return;
      }
      await vscode.env.clipboard.writeText(item.branch.name);
      await vscode.window.showInformationMessage(`Copied ${item.branch.name}.`);
    })
  ];
}

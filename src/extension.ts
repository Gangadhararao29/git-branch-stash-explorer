import * as path from 'path';
import * as vscode from 'vscode';
import { AheadBehind, BranchService, PullResult } from './git/branchService';
import { getGitApi, GitApi, GitChangeStatus, GitRepository } from './git/gitApi';
import { Stash, StashDropError, StashService } from './git/stashService';
import { runGit } from './git/gitRunner';
import { BranchTreeProvider } from './providers/branchTreeProvider';
import { BranchItem, StashItem } from './providers/treeItems';
import { StashTreeProvider } from './providers/stashTreeProvider';

function runWithProgress<T>(title: string, task: (progress: vscode.Progress<{ message?: string; increment?: number }>) => Promise<T>): Thenable<T> {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: false },
    task
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function contextItems<T>(argument: T | undefined, selection: readonly T[], key: (item: T) => string): T[] {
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

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const branchService = new BranchService();
  const stashService = new StashService();
  const branchProvider = new BranchTreeProvider(branchService);
  const stashProvider = new StashTreeProvider(stashService);
  const branchView = vscode.window.createTreeView('branchExplorer', {
    treeDataProvider: branchProvider,
    canSelectMany: true
  });
  const stashView = vscode.window.createTreeView('stashExplorer', {
    treeDataProvider: stashProvider,
    canSelectMany: true
  });
  context.subscriptions.push(branchView, stashView, branchProvider, stashProvider);

  let api: GitApi | undefined;
  try {
    api = await getGitApi();
  } catch (error) {
    await vscode.window.showErrorMessage(`Could not initialize the built-in Git extension: ${messageOf(error)}`);
    return;
  }
  if (!api) {
    await vscode.window.showWarningMessage('The built-in Git extension is unavailable. Git Branch & Stash Explorer cannot discover repositories.');
    return;
  }

  const repositories = new Map<string, GitRepository>();
  const watchers = new Map<string, vscode.FileSystemWatcher[]>();
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const refresh = (repositoryPath?: string) => {
    branchService.invalidate(repositoryPath);
    if (refreshTimer) { clearTimeout(refreshTimer); }
    refreshTimer = setTimeout(() => {
      const paths = [...repositories.keys()];
      branchProvider.setRepositories(paths);
      stashProvider.setRepositories(paths);
    }, 150);
  };
  context.subscriptions.push({
    dispose: () => {
      if (refreshTimer) { clearTimeout(refreshTimer); }
    }
  });

  const addRepository = (repository: GitRepository) => {
    const root = repository.rootUri.fsPath;
    if (repositories.has(root)) { return; }
    repositories.set(root, repository);
    const workspaceWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(repository.rootUri, '.git/**')
    );
    workspaceWatcher.onDidChange(() => refresh(root), undefined, context.subscriptions);
    workspaceWatcher.onDidCreate(() => refresh(root), undefined, context.subscriptions);
    workspaceWatcher.onDidDelete(() => refresh(root), undefined, context.subscriptions);
    watchers.set(root, [workspaceWatcher]);
    context.subscriptions.push(repository.state.onDidChange(() => refresh(root)), workspaceWatcher);
    void runGit(root, ['rev-parse', '--absolute-git-dir']).then((gitDirectory) => {
      if (repositories.get(root) !== repository) { return; }
      const gitWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(gitDirectory), '**')
      );
      gitWatcher.onDidChange(() => refresh(root), undefined, context.subscriptions);
      gitWatcher.onDidCreate(() => refresh(root), undefined, context.subscriptions);
      gitWatcher.onDidDelete(() => refresh(root), undefined, context.subscriptions);
      watchers.get(root)?.push(gitWatcher);
      context.subscriptions.push(gitWatcher);
    }, (error: unknown) => {
      void vscode.window.showWarningMessage(
        `Could not monitor Git metadata for ${root}: ${messageOf(error)}`
      );
    });
    refresh(root);
  };

  const removeRepository = (repository: GitRepository) => {
    const root = repository.rootUri.fsPath;
    repositories.delete(root);
    watchers.get(root)?.forEach((watcher) => watcher.dispose());
    watchers.delete(root);
    refresh(root);
  };

  api.repositories.forEach(addRepository);
  context.subscriptions.push(
    api.onDidOpenRepository(addRepository),
    api.onDidCloseRepository(removeRepository)
  );
  branchProvider.setRepositories([...repositories.keys()]);
  stashProvider.setRepositories([...repositories.keys()]);

  const branchItems = (argument: unknown, selection: readonly unknown[]) => contextItems(
    argument instanceof BranchItem ? argument : undefined,
    selection.filter((item): item is BranchItem => item instanceof BranchItem),
    (item) => `${item.repositoryPath}\0${item.branch.isRemote}\0${item.branch.name}`
  );

  const stashItems = (argument: unknown, selection: readonly unknown[]) => contextItems(
    argument instanceof StashItem ? argument : undefined,
    selection.filter((item): item is StashItem => item instanceof StashItem),
    (item) => `${item.repositoryPath}\0${item.stash.hash}`
  );

  const selectedBranch = (argument: unknown, selection: readonly unknown[]): BranchItem | undefined => {
    if (argument instanceof BranchItem) { return argument; }
    const items = branchItems(undefined, selection);
    return items.length === 1 ? items[0] : undefined;
  };

  const selectedStash = (argument: unknown, selection: readonly unknown[]): StashItem | undefined => {
    if (argument instanceof StashItem) { return argument; }
    const items = stashItems(undefined, selection);
    return items.length === 1 ? items[0] : undefined;
  };

  const chooseRepository = async (placeHolder: string): Promise<string | undefined> => {
    const roots = [...repositories.keys()];
    if (roots.length === 0) {
      await vscode.window.showInformationMessage('No Git repositories are open.');
      return undefined;
    }
    if (roots.length === 1) { return roots[0]; }
    const choice = await vscode.window.showQuickPick(roots.map((value) => ({
      label: path.basename(value) || value,
      description: value,
      value
    })), { placeHolder });
    return choice?.value;
  };

  const refreshBranches = (repositoryPath?: string) => {
    branchService.invalidate(repositoryPath);
    branchProvider.refresh();
  };
  const updateViews = (repositoryPath?: string) => {
    refreshBranches(repositoryPath);
    stashProvider.refresh();
  };
  const setBranchFilter = async (value: string) => {
    branchProvider.setFilter(value);
    const filter = branchProvider.filter;
    branchView.message = filter ? `Filter: ${filter}` : undefined;
    await vscode.commands.executeCommand('setContext', 'branchStashExplorer.branchFilterActive', Boolean(filter));
  };
  const setStashFilter = async (value: string) => {
    stashProvider.setFilter(value);
    const filter = stashProvider.filter;
    stashView.message = filter ? `Filter: ${filter}` : undefined;
    await vscode.commands.executeCommand('setContext', 'branchStashExplorer.stashFilterActive', Boolean(filter));
  };
  await vscode.commands.executeCommand('setContext', 'branchStashExplorer.branchFilterActive', false);
  await vscode.commands.executeCommand('setContext', 'branchStashExplorer.stashFilterActive', false);

  context.subscriptions.push(
    vscode.commands.registerCommand('branchStashExplorer.refreshBranches', () => refreshBranches()),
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
      const root = await chooseRepository('Choose a repository to fetch');
      if (!root) { return; }
      const repoName = path.basename(root) || root;
      try {
        await runWithProgress(`Fetching remotes for ${repoName}...`, () => branchService.fetchRepository(root));
        await vscode.window.showInformationMessage(`Fetched all configured remotes for ${repoName}.`);
      } catch (error) {
        await vscode.window.showErrorMessage(`Repository fetch failed for ${repoName}: ${messageOf(error)}`);
      } finally {
        updateViews(root);
      }
    }),
    vscode.commands.registerCommand('branchStashExplorer.refreshStashes', () => stashProvider.refresh()),
    vscode.commands.registerCommand('branchStashExplorer.filterStashes', async () => {
      const filter = await vscode.window.showInputBox({
        prompt: 'Filter stashes by message or branch',
        placeHolder: 'Leave empty to show all stashes',
        value: stashProvider.filter
      });
      if (filter !== undefined) { await setStashFilter(filter); }
    }),
    vscode.commands.registerCommand('branchStashExplorer.clearStashFilter', () => setStashFilter('')),
    vscode.commands.registerCommand('branchStashExplorer.createBranch', async () => {
      const root = await chooseRepository('Choose a repository to create a branch in');
      if (!root) { return; }
      const name = await vscode.window.showInputBox({ prompt: 'New local branch name' });
      if (!name) { return; }
      try {
        await branchService.create(root, name);
        updateViews(root);
      } catch (error) {
        await vscode.window.showErrorMessage(`Could not create branch: ${messageOf(error)}`);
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
        await vscode.window.showErrorMessage(`Could not checkout ${item.branch.name}: ${messageOf(error)}`);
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
        await vscode.window.showErrorMessage(`Fetch failed for ${item.branch.name}: ${messageOf(error)}`);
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
        await vscode.window.showErrorMessage(`Pull Latest failed for ${item.branch.name}: ${messageOf(error)}`);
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
        const gitApi = api;
        const repository = gitApi?.getRepository(vscode.Uri.file(item.repositoryPath));
        const commands = await vscode.commands.getCommands();
        if (gitApi && repository && commands.includes('_workbench.openMultiDiffEditor')) {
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
        await vscode.window.showErrorMessage(`Could not rename ${item.branch.name}: ${messageOf(error)}`);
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
        await vscode.window.showErrorMessage(`Could not delete ${item.branch.name}: ${messageOf(error)}`);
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
    }),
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
  );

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
        await vscode.window.showErrorMessage(`${action} failed in ${path.basename(item.repositoryPath)}: ${details}`);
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

  async function runStashOperation(item: StashItem, operation: 'apply' | 'pop'): Promise<void> {
    try {
      await runWithProgress(
        `${operation === 'apply' ? 'Applying' : 'Popping'} ${item.stash.ref}...`,
        () => stashService[operation](item.repositoryPath, item.stash)
      );
    } catch (error) {
      await vscode.window.showErrorMessage(`Could not ${operation} ${item.stash.ref}: ${messageOf(error)}`);
    }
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
    const repository = repositories.get(item.repositoryPath)
      ?? api?.getRepository(vscode.Uri.file(item.repositoryPath));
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
}

export function deactivate(): void {}

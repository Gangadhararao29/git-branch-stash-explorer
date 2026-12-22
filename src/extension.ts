import * as vscode from 'vscode';
import { registerBranchCommands } from './commands/branchCommands';
import { messageOf } from './commands/commandHelpers';
import { registerStashCommands } from './commands/stashCommands';
import { RefreshCoordinator } from './core/refreshCoordinator';
import { RepositoryManager } from './core/repositoryManager';
import { BranchService } from './git/branchService';
import { getGitApi, GitApi } from './git/gitApi';
import { StashService } from './git/stashService';
import { BranchTreeProvider } from './providers/branchTreeProvider';
import { StashTreeProvider } from './providers/stashTreeProvider';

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

  let repositoryManager: RepositoryManager;
  const refreshCoordinator = new RefreshCoordinator((repositoryPaths) => {
    if (repositoryPaths && repositoryPaths.length > 0) {
      for (const repositoryPath of repositoryPaths) {
        branchService.invalidate(repositoryPath);
        stashService.invalidate(repositoryPath);
      }
    } else {
      branchService.invalidate();
      stashService.invalidate();
    }
    const paths = repositoryManager.getRepositoryPaths();
    branchProvider.setRepositories(paths);
    stashProvider.setRepositories(paths);
  });

  repositoryManager = new RepositoryManager(api, refreshCoordinator);
  context.subscriptions.push(
    refreshCoordinator,
    repositoryManager,
    repositoryManager.onDidChangeRepositories((paths) => {
      branchProvider.setRepositories(paths);
      stashProvider.setRepositories(paths);
    })
  );

  repositoryManager.initialize();

  const updateViews = (repositoryPath?: string) => {
    branchService.invalidate(repositoryPath);
    stashService.invalidate(repositoryPath);
    branchProvider.refresh();
    stashProvider.refresh();
  };

  await vscode.commands.executeCommand('setContext', 'branchStashExplorer.branchFilterActive', false);
  await vscode.commands.executeCommand('setContext', 'branchStashExplorer.stashFilterActive', false);

  context.subscriptions.push(
    ...registerBranchCommands({
      gitApi: api,
      repositoryManager,
      branchService,
      branchProvider,
      branchView,
      updateViews
    }),
    ...registerStashCommands({
      repositoryManager,
      stashService,
      stashProvider,
      stashView
    })
  );
}

export function deactivate(): void {}

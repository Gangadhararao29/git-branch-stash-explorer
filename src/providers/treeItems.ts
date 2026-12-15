import * as vscode from 'vscode';
import { AheadBehind, Branch } from '../git/branchService';
import { Stash } from '../git/stashService';

export class RepositoryItem extends vscode.TreeItem {
  constructor(
    readonly repositoryPath: string,
    label: string,
    readonly kind: 'branchRepository' | 'stashRepository'
  ) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = JSON.stringify([kind, repositoryPath]);
    this.contextValue = kind;
    this.iconPath = new vscode.ThemeIcon('repo');
  }
}

export class BranchItem extends vscode.TreeItem {
  readonly contextValue: string;

  constructor(readonly repositoryPath: string, readonly branch: Branch) {
    super(branch.name, vscode.TreeItemCollapsibleState.None);
    this.id = JSON.stringify(['branch', repositoryPath, branch.isRemote, branch.name]);
    const category = branch.isRemote ? 'Remote' : branch.isCurrent ? 'Current' : 'Local';
    this.contextValue = `branch${category}${!branch.isRemote && branch.upstream ? 'Tracked' : ''}`;
    this.updateDescription();
    this.iconPath = new vscode.ThemeIcon(branch.isCurrent ? 'check' : branch.isRemote ? 'cloud' : 'git-branch');
    this.tooltip = branch.upstream ? `Upstream: ${branch.upstream}` : branch.name;
  }

  updateAheadBehind(counts: AheadBehind | undefined): void {
    this.aheadBehind = counts;
    this.updateDescription();
  }

  private aheadBehind?: AheadBehind;

  private updateDescription(): void {
    this.description = [
      this.branch.isCurrent ? 'current' : '',
      this.aheadBehind ? `↑${this.aheadBehind.ahead} ↓${this.aheadBehind.behind}` : '',
      this.branch.upstream ?? '',
      this.branch.isRemote ? 'remote' : ''
    ].filter(Boolean).join(' · ');
  }
}

export class BranchGroupItem extends vscode.TreeItem {
  constructor(
    readonly repositoryPath: string,
    readonly isRemote: boolean
  ) {
    super(isRemote ? 'Remote Branches' : 'Local Branches', vscode.TreeItemCollapsibleState.Expanded);
    this.id = JSON.stringify(['branchGroup', repositoryPath, isRemote]);
    this.contextValue = 'branchGroup';
    this.iconPath = new vscode.ThemeIcon(isRemote ? 'cloud' : 'git-branch');
  }
}

export class StashItem extends vscode.TreeItem {
  readonly contextValue = 'stash';

  constructor(readonly repositoryPath: string, readonly stash: Stash) {
    super(stash.message || stash.ref, vscode.TreeItemCollapsibleState.None);
    this.id = JSON.stringify(['stash', repositoryPath, stash.hash]);
    this.command = {
      command: 'branchStashExplorer.viewStashChanges',
      title: 'View Stash Changes',
      arguments: [this]
    };
    this.description = `${stash.ref}${stash.branch ? ` · ${stash.branch}` : ''}`;
    this.tooltip = `${stash.ref} (${stash.hash})`;
    this.iconPath = new vscode.ThemeIcon('archive');
  }
}

export class EmptyItem extends vscode.TreeItem {
  constructor(message: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'empty';
  }
}

export class ErrorItem extends vscode.TreeItem {
  constructor(message: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'error';
    this.iconPath = new vscode.ThemeIcon('error');
    this.tooltip = message;
  }
}

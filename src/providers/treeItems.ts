import * as vscode from 'vscode';
import { AheadBehind, Branch } from '../git/branchService';
import { Stash } from '../git/stashService';

export class RepositoryItem extends vscode.TreeItem {
  constructor(
    readonly repositoryPath: string,
    label: string,
    readonly kind: 'branchRepository' | 'stashRepository',
    description?: string
  ) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = JSON.stringify([kind, repositoryPath]);
    this.contextValue = kind;
    this.description = description;
    this.tooltip = repositoryPath;
    this.iconPath = new vscode.ThemeIcon('repo');
  }
}

export class BranchItem extends vscode.TreeItem {
  readonly contextValue: string;
  private aheadBehindValue?: AheadBehind;

  constructor(readonly repositoryPath: string, readonly branch: Branch) {
    super(branch.name, vscode.TreeItemCollapsibleState.None);
    this.id = JSON.stringify(['branch', repositoryPath, branch.isRemote, branch.name]);
    const category = branch.isRemote ? 'Remote' : branch.isCurrent ? 'Current' : 'Local';
    this.contextValue = `branch${category}${!branch.isRemote && branch.upstream ? 'Tracked' : ''}`;
    this.command = {
      command: 'branchStashExplorer.handleBranchClick',
      title: 'Checkout Branch',
      arguments: [this]
    };
    this.iconPath = new vscode.ThemeIcon(
      branch.isCurrent ? 'check' : branch.isRemote ? 'cloud' : 'git-branch'
    );
    this.updateDescription();
    this.updateTooltip();
  }

  get aheadBehind(): AheadBehind | undefined {
    return this.aheadBehindValue;
  }

  updateAheadBehind(counts: AheadBehind | undefined): void {
    this.aheadBehindValue = counts;
    this.updateDescription();
    this.updateTooltip();
  }

  private formatAheadBehindCompact(): string {
    if (!this.aheadBehindValue) {
      return '';
    }
    const { ahead, behind } = this.aheadBehindValue;
    if (ahead === 0 && behind === 0) {
      return '';
    }
    const parts: string[] = [];
    if (ahead > 0) {
      parts.push(`↑${ahead}`);
    }
    if (behind > 0) {
      parts.push(`↓${behind}`);
    }
    return parts.join(' ');
  }

  private isNonDefaultUpstream(): boolean {
    if (!this.branch.upstream) {
      return false;
    }
    return this.branch.upstream !== `origin/${this.branch.name}`;
  }

  private updateDescription(): void {
    const parts: string[] = [];
    if (this.branch.isCurrent) {
      parts.push('current');
    }
    const compactCounts = this.formatAheadBehindCompact();
    if (compactCounts) {
      parts.push(compactCounts);
    }
    if (!this.branch.isRemote && this.branch.upstream && (this.isNonDefaultUpstream() || !compactCounts)) {
      parts.push(this.branch.upstream);
    }
    this.description = parts.join(' · ');
  }

  private updateTooltip(): void {
    const lines: string[] = [];
    const kindLabel = this.branch.isRemote
      ? 'Remote branch'
      : this.branch.isCurrent
        ? 'Current local branch'
        : 'Local branch';
    lines.push(`**${this.branch.name}** (${kindLabel})`);
    if (this.branch.upstream) {
      lines.push(`Upstream: \`${this.branch.upstream}\``);
    }
    if (this.aheadBehindValue) {
      const { ahead, behind } = this.aheadBehindValue;
      if (ahead === 0 && behind === 0) {
        lines.push('Status: Up to date with upstream');
      } else {
        lines.push(`Status: ${ahead} ahead, ${behind} behind`);
      }
    }
    const md = new vscode.MarkdownString(lines.join('  \n'));
    this.tooltip = md;
  }
}

export class BranchGroupItem extends vscode.TreeItem {
  constructor(
    readonly repositoryPath: string,
    readonly isRemote: boolean,
    count?: number
  ) {
    const baseLabel = isRemote ? 'Remote Branches' : 'Local Branches';
    super(
      count !== undefined ? `${baseLabel} (${count})` : baseLabel,
      vscode.TreeItemCollapsibleState.Expanded
    );
    this.id = JSON.stringify(['branchGroup', repositoryPath, isRemote]);
    this.contextValue = 'branchGroup';
    this.iconPath = new vscode.ThemeIcon(isRemote ? 'cloud' : 'git-branch');
  }

  setCount(count: number): void {
    const baseLabel = this.isRemote ? 'Remote Branches' : 'Local Branches';
    this.label = `${baseLabel} (${count})`;
  }
}

export class StashItem extends vscode.TreeItem {
  readonly contextValue = 'stash';
  private fileCountValue?: number;

  constructor(readonly repositoryPath: string, readonly stash: Stash) {
    super(stash.message || stash.ref, vscode.TreeItemCollapsibleState.None);
    this.id = JSON.stringify(['stash', repositoryPath, stash.hash]);
    this.command = {
      command: 'branchStashExplorer.viewStashChanges',
      title: 'View Stash Changes',
      arguments: [this]
    };
    this.iconPath = new vscode.ThemeIcon('archive');
    this.updateDescription();
    this.updateTooltip();
  }

  updateFileCount(count: number | undefined): void {
    this.fileCountValue = count;
    this.updateDescription();
    this.updateTooltip();
  }

  private updateDescription(): void {
    const fileLabel = this.fileCountValue === undefined
      ? ''
      : `${this.fileCountValue} ${this.fileCountValue === 1 ? 'file' : 'files'}`;
    this.description = [
      this.stash.ref,
      this.stash.branch ?? '',
      fileLabel
    ].filter(Boolean).join(' · ');
  }

  private updateTooltip(): void {
    const lines: string[] = [
      `**${this.stash.message || this.stash.ref}**`,
      `Reference: \`${this.stash.ref}\` (\`${this.stash.hash.slice(0, 8)}\`)`
    ];
    if (this.stash.branch) {
      lines.push(`Branch: \`${this.stash.branch}\``);
    }
    if (this.fileCountValue !== undefined) {
      lines.push(`Changed files: ${this.fileCountValue}`);
    }
    this.tooltip = new vscode.MarkdownString(lines.join('  \n'));
  }
}

export class EmptyItem extends vscode.TreeItem {
  constructor(message: string, tooltip?: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'empty';
    this.iconPath = new vscode.ThemeIcon('info');
    if (tooltip) {
      this.tooltip = tooltip;
    }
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

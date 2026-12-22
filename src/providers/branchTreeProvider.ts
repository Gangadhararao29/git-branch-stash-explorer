import * as path from 'path';
import * as vscode from 'vscode';
import { AheadBehind, Branch, BranchService } from '../git/branchService';
import {
  BranchGroupItem,
  BranchItem,
  EmptyItem,
  ErrorItem,
  RepositoryItem
} from './treeItems';

export type BranchTreeItem =
  | RepositoryItem
  | BranchGroupItem
  | BranchItem
  | EmptyItem
  | ErrorItem;

export class BranchTreeProvider implements vscode.TreeDataProvider<BranchTreeItem> {
  private readonly changed = new vscode.EventEmitter<BranchTreeItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private repositories: readonly string[] = [];
  private generation = 0;
  private readonly countResults = new Map<string, ReadonlyMap<string, AheadBehind>>();
  private readonly pendingCountRequests = new Map<string, Promise<ReadonlyMap<string, AheadBehind>>>();
  private readonly branchListCache = new Map<string, Promise<Branch[]>>();
  private filterText = '';

  constructor(private readonly service: BranchService) {}

  setRepositories(paths: readonly string[]): void {
    this.repositories = paths;
    this.refresh();
  }

  get filter(): string {
    return this.filterText;
  }

  setFilter(value: string): void {
    this.filterText = value.trim().toLocaleLowerCase();
    this.refresh();
  }

  refresh(): void {
    this.generation++;
    this.countResults.clear();
    this.pendingCountRequests.clear();
    this.branchListCache.clear();
    this.changed.fire(undefined);
  }

  private getOrFetchAheadBehind(
    repositoryPath: string,
    generation: number
  ): Promise<ReadonlyMap<string, AheadBehind>> {
    const existing = this.pendingCountRequests.get(repositoryPath);
    if (existing) {
      return existing;
    }
    const request = this.service.getAheadBehind(repositoryPath).then(
      (counts) => {
        if (this.pendingCountRequests.get(repositoryPath) === request) {
          this.pendingCountRequests.delete(repositoryPath);
        }
        if (generation === this.generation) {
          this.countResults.set(repositoryPath, counts);
        }
        return counts;
      },
      (error) => {
        if (this.pendingCountRequests.get(repositoryPath) === request) {
          this.pendingCountRequests.delete(repositoryPath);
        }
        throw error;
      }
    );
    this.pendingCountRequests.set(repositoryPath, request);
    return request;
  }

  getTreeItem(item: BranchTreeItem): vscode.TreeItem {
    return item;
  }

  private getBranches(repositoryPath: string): Promise<Branch[]> {
    const cached = this.branchListCache.get(repositoryPath);
    if (cached) {
      return cached;
    }
    const promise = this.service.list(repositoryPath);
    this.branchListCache.set(repositoryPath, promise);
    void promise.catch(() => {
      if (this.branchListCache.get(repositoryPath) === promise) {
        this.branchListCache.delete(repositoryPath);
      }
    });
    return promise;
  }

  async getChildren(element?: BranchTreeItem): Promise<BranchTreeItem[]> {
    if (element instanceof RepositoryItem && element.kind !== 'branchRepository') {
      return [];
    }

    const repositoryPath =
      element instanceof RepositoryItem
        ? element.repositoryPath
        : !element && this.repositories.length === 1
          ? this.repositories[0]
          : undefined;

    if (repositoryPath !== undefined) {
      try {
        const allBranches = await this.getBranches(repositoryPath);
        const filtered = this.filterText
          ? allBranches.filter((b) => b.name.toLocaleLowerCase().includes(this.filterText))
          : allBranches;
        const localCount = filtered.filter((b) => !b.isRemote).length;
        const remoteCount = filtered.filter((b) => b.isRemote).length;
        return [
          new BranchGroupItem(repositoryPath, false, localCount),
          new BranchGroupItem(repositoryPath, true, remoteCount)
        ];
      } catch {
        return [
          new BranchGroupItem(repositoryPath, false),
          new BranchGroupItem(repositoryPath, true)
        ];
      }
    }

    if (element instanceof BranchGroupItem) {
      try {
        const allBranches = await this.getBranches(element.repositoryPath);
        const filtered = allBranches
          .filter((branch) => branch.isRemote === element.isRemote)
          .filter((branch) => branch.name.toLocaleLowerCase().includes(this.filterText));

        if (filtered.length === 0) {
          return [
            new EmptyItem(
              this.filterText
                ? `No matching ${element.isRemote ? 'remote' : 'local'} branches`
                : `No ${element.isRemote ? 'remote' : 'local'} branches`,
              this.filterText
                ? 'Clear the branch filter to see all branches.'
                : undefined
            )
          ];
        }

        const branches = filtered.map((branch) => new BranchItem(element.repositoryPath, branch));
        if (!element.isRemote) {
          const cachedCounts = this.countResults.get(element.repositoryPath);
          if (cachedCounts) {
            for (const item of branches) {
              item.updateAheadBehind(cachedCounts.get(item.branch.name));
            }
          } else {
            const generation = this.generation;
            void this.getOrFetchAheadBehind(element.repositoryPath, generation).then(
              (counts) => {
                if (generation !== this.generation) {
                  return;
                }
                for (const item of branches) {
                  item.updateAheadBehind(counts.get(item.branch.name));
                  this.changed.fire(item);
                }
              },
              () => {
                // Background ahead/behind metadata failures should not spam notifications.
              }
            );
          }
        }
        return branches;
      } catch (error) {
        return [new ErrorItem(`Unable to load branches: ${String(error)}`)];
      }
    }

    if (element) {
      return [];
    }

    if (this.repositories.length === 0) {
      return [
        new EmptyItem(
          'No Git repositories found',
          'Open a folder or workspace containing a Git repository.'
        )
      ];
    }

    const nameCounts = new Map<string, number>();
    for (const repoPath of this.repositories) {
      const name = path.basename(repoPath) || repoPath;
      nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }

    return this.repositories.map((repoPath) => {
      const name = path.basename(repoPath) || repoPath;
      const duplicateName = (nameCounts.get(name) ?? 0) > 1;
      const parentName = path.basename(path.dirname(repoPath)) || repoPath;
      return new RepositoryItem(
        repoPath,
        name,
        'branchRepository',
        duplicateName ? parentName : undefined
      );
    });
  }

  dispose(): void {
    this.changed.dispose();
  }
}

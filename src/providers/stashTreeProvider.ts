import * as path from 'path';
import * as vscode from 'vscode';
import { Stash, StashService } from '../git/stashService';
import { EmptyItem, ErrorItem, RepositoryItem, StashItem } from './treeItems';

export type StashTreeItem = RepositoryItem | StashItem | EmptyItem | ErrorItem;

export class StashTreeProvider implements vscode.TreeDataProvider<StashTreeItem> {
  private readonly changed = new vscode.EventEmitter<StashTreeItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private repositories: readonly string[] = [];
  private generation = 0;
  private readonly countResults = new Map<string, ReadonlyMap<string, number>>();
  private readonly pendingCountRequests = new Map<string, Promise<ReadonlyMap<string, number>>>();
  private readonly stashListCache = new Map<string, Promise<Stash[]>>();
  private filterText = '';

  constructor(private readonly service: StashService) {}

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
    this.stashListCache.clear();
    this.changed.fire(undefined);
  }

  getTreeItem(item: StashTreeItem): vscode.TreeItem {
    return item;
  }

  private getStashes(repositoryPath: string): Promise<Stash[]> {
    const cached = this.stashListCache.get(repositoryPath);
    if (cached) {
      return cached;
    }
    const promise = this.service.list(repositoryPath);
    this.stashListCache.set(repositoryPath, promise);
    void promise.catch(() => {
      if (this.stashListCache.get(repositoryPath) === promise) {
        this.stashListCache.delete(repositoryPath);
      }
    });
    return promise;
  }

  private getOrFetchFileCounts(
    repositoryPath: string,
    stashes: readonly Stash[],
    generation: number,
    onCounts?: (counts: ReadonlyMap<string, number>) => void
  ): Promise<ReadonlyMap<string, number>> {
    const requestKey = `${repositoryPath}\0${this.filterText}`;
    const existing = this.pendingCountRequests.get(requestKey);
    if (existing) {
      if (onCounts) {
        void existing.then(onCounts);
      }
      return existing;
    }
    const request = this.service.getFileCounts(repositoryPath, stashes).then(
      (counts) => {
        if (this.pendingCountRequests.get(requestKey) === request) {
          this.pendingCountRequests.delete(requestKey);
        }
        if (generation === this.generation) {
          this.countResults.set(repositoryPath, counts);
          onCounts?.(counts);
        }
        return counts;
      },
      (error) => {
        if (this.pendingCountRequests.get(requestKey) === request) {
          this.pendingCountRequests.delete(requestKey);
        }
        throw error;
      }
    );
    this.pendingCountRequests.set(requestKey, request);
    return request;
  }

  async getChildren(element?: StashTreeItem): Promise<StashTreeItem[]> {
    if (element instanceof RepositoryItem && element.kind !== 'stashRepository') {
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
        const allStashes = await this.getStashes(repositoryPath);
        const filteredStashes = this.filterText
          ? allStashes.filter(
              (stash) =>
                stash.message.toLocaleLowerCase().includes(this.filterText) ||
                (stash.branch ?? '').toLocaleLowerCase().includes(this.filterText)
            )
          : allStashes;

        if (filteredStashes.length === 0) {
          return [
            new EmptyItem(
              this.filterText ? 'No matching stashes' : 'No stashes',
              this.filterText
                ? 'Clear the stash filter to see all stashes.'
                : 'Use Create Stash to save uncommitted changes.'
            )
          ];
        }

        const items = filteredStashes.map((stash) => new StashItem(repositoryPath, stash));
        const cachedCounts = this.countResults.get(repositoryPath);
        if (cachedCounts) {
          for (const item of items) {
            item.updateFileCount(cachedCounts.get(item.stash.hash));
          }
        } else if (filteredStashes.length > 0) {
          const generation = this.generation;
          void this.getOrFetchFileCounts(
            repositoryPath,
            filteredStashes,
            generation,
            (counts) => {
              for (const item of items) {
                item.updateFileCount(counts.get(item.stash.hash));
                this.changed.fire(item);
              }
            }
          );
        }
        return items;
      } catch (error) {
        return [new ErrorItem(`Unable to load stashes: ${String(error)}`)];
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
        'stashRepository',
        duplicateName ? parentName : undefined
      );
    });
  }

  dispose(): void {
    this.changed.dispose();
  }
}

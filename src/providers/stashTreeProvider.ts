import * as vscode from "vscode";
import { StashService } from "../git/stashService";
import { EmptyItem, ErrorItem, RepositoryItem, StashItem } from "./treeItems";

export type StashTreeItem = RepositoryItem | StashItem | EmptyItem | ErrorItem;

export class StashTreeProvider implements vscode.TreeDataProvider<StashTreeItem> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private repositories: readonly string[] = [];

  constructor(private readonly service: StashService) {}

  setRepositories(paths: readonly string[]): void {
    this.repositories = paths;
    this.refresh();
  }

  refresh(): void {
    this.changed.fire();
  }
  getTreeItem(item: StashTreeItem): vscode.TreeItem {
    return item;
  }

  async getChildren(element?: StashTreeItem): Promise<StashTreeItem[]> {
    if (
      element instanceof RepositoryItem &&
      element.kind !== "stashRepository"
    ) {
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
        return (await this.service.list(repositoryPath)).map(
          (stash) => new StashItem(repositoryPath, stash),
        );
      } catch (error) {
        return [new ErrorItem(`Unable to load stashes: ${String(error)}`)];
      }
    }
    if (element) {
      return [];
    }
    if (this.repositories.length === 0) {
      return [new EmptyItem("No Git repositories found")];
    }
    return this.repositories.map(
      (path) =>
        new RepositoryItem(
          path,
          path.split(/[\\/]/).pop() || path,
          "stashRepository",
        ),
    );
  }

  dispose(): void {
    this.changed.dispose();
  }
}

import * as vscode from "vscode";
import { AheadBehind, BranchService } from "../git/branchService";
import {
  BranchGroupItem,
  BranchItem,
  EmptyItem,
  ErrorItem,
  RepositoryItem,
} from "./treeItems";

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
  private readonly countResults = new Map<
    string,
    ReadonlyMap<string, AheadBehind>
  >();
  private filterText = "";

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
    this.changed.fire(undefined);
  }

  getTreeItem(item: BranchTreeItem): vscode.TreeItem {
    return item;
  }

  async getChildren(element?: BranchTreeItem): Promise<BranchTreeItem[]> {
    if (
      element instanceof RepositoryItem &&
      element.kind !== "branchRepository"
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
      return [
        new BranchGroupItem(repositoryPath, false),
        new BranchGroupItem(repositoryPath, true),
      ];
    }
    if (element instanceof BranchGroupItem) {
      try {
        const branches = (await this.service.list(element.repositoryPath))
          .filter((branch) => branch.isRemote === element.isRemote)
          .filter((branch) =>
            branch.name.toLocaleLowerCase().includes(this.filterText),
          )
          .map((branch) => new BranchItem(element.repositoryPath, branch));
        if (!element.isRemote) {
          const cachedCounts = this.countResults.get(element.repositoryPath);
          if (cachedCounts) {
            for (const item of branches) {
              item.updateAheadBehind(cachedCounts.get(item.branch.name));
            }
          } else {
            const generation = this.generation;
            void this.service.getAheadBehind(element.repositoryPath).then(
              (counts) => {
                if (generation !== this.generation) {
                  return;
                }
                this.countResults.set(element.repositoryPath, counts);
                for (const item of branches) {
                  item.updateAheadBehind(counts.get(item.branch.name));
                  this.changed.fire(item);
                }
              },
              (error: unknown) => {
                if (generation === this.generation) {
                  void vscode.window.showWarningMessage(
                    `Could not calculate branch ahead/behind counts: ${String(error)}`,
                  );
                }
              },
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
      return [new EmptyItem("No Git repositories found")];
    }
    return this.repositories.map(
      (path) =>
        new RepositoryItem(
          path,
          path.split(/[\\/]/).pop() || path,
          "branchRepository",
        ),
    );
  }

  dispose(): void {
    this.changed.dispose();
  }
}

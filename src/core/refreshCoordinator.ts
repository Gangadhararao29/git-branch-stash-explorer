import * as vscode from 'vscode';

export type RefreshHandler = (repositoryPaths?: readonly string[]) => void;

export class RefreshCoordinator implements vscode.Disposable {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingPaths = new Set<string>();
  private refreshAll = false;
  private disposed = false;

  constructor(
    private readonly handler: RefreshHandler,
    private readonly debounceMs = 150
  ) {}

  schedule(repositoryPath?: string): void {
    if (this.disposed) {
      return;
    }
    if (repositoryPath) {
      if (!this.refreshAll) {
        this.pendingPaths.add(repositoryPath);
      }
    } else {
      this.refreshAll = true;
      this.pendingPaths.clear();
    }

    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.flush();
    }, this.debounceMs);
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed) {
      return;
    }
    const all = this.refreshAll;
    const paths = all ? undefined : [...this.pendingPaths];
    this.refreshAll = false;
    this.pendingPaths.clear();
    this.handler(paths);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingPaths.clear();
    this.refreshAll = false;
  }
}

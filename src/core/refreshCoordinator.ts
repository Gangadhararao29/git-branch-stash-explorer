import type * as vscode from 'vscode';

export type RefreshHandler = (repositoryPaths?: readonly string[]) => void;

export class RefreshCoordinator implements vscode.Disposable {
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private maxDelayTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingPaths = new Set<string>();
  private refreshAll = false;
  private disposed = false;

  constructor(
    private readonly handler: RefreshHandler,
    private readonly debounceMs = 150,
    private readonly maxDelayMs = 1000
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

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.flush();
    }, this.debounceMs);

    if (!this.maxDelayTimer && this.maxDelayMs > 0) {
      this.maxDelayTimer = setTimeout(() => {
        this.flush();
      }, this.maxDelayMs);
    }
  }

  flush(): void {
    this.clearTimers();
    if (this.disposed) {
      return;
    }
    const all = this.refreshAll;
    const paths = all ? undefined : [...this.pendingPaths];
    this.refreshAll = false;
    this.pendingPaths.clear();
    this.handler(paths);
  }

  private clearTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.maxDelayTimer) {
      clearTimeout(this.maxDelayTimer);
      this.maxDelayTimer = undefined;
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearTimers();
    this.pendingPaths.clear();
    this.refreshAll = false;
  }
}

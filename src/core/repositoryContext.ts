import * as vscode from 'vscode';
import { GitRepository } from '../git/gitApi';

export class RepositoryContext implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;

  gitDir?: string;
  commonGitDir?: string;
  isWorktree = false;

  constructor(
    readonly rootPath: string,
    readonly repository: GitRepository
  ) {}

  get isDisposed(): boolean {
    return this.disposed;
  }

  track<T extends vscode.Disposable>(disposable: T): T {
    if (this.disposed) {
      disposable.dispose();
      return disposable;
    }
    this.disposables.push(disposable);
    return disposable;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}

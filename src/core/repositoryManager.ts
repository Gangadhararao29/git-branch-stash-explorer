import * as path from 'path';
import * as vscode from 'vscode';
import { GitApi, GitRepository } from '../git/gitApi';
import { runGit } from '../git/gitRunner';
import { RefreshCoordinator } from './refreshCoordinator';
import { RepositoryContext } from './repositoryContext';

export class RepositoryManager implements vscode.Disposable {
  private readonly contexts = new Map<string, RepositoryContext>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly repositoriesChanged = new vscode.EventEmitter<readonly string[]>();
  readonly onDidChangeRepositories = this.repositoriesChanged.event;
  private disposed = false;

  constructor(
    private readonly api: GitApi,
    private readonly refreshCoordinator: RefreshCoordinator
  ) {}

  initialize(): void {
    if (this.disposed) {
      return;
    }
    for (const repository of this.api.repositories) {
      this.addRepository(repository);
    }
    this.disposables.push(
      this.api.onDidOpenRepository((repository) => this.addRepository(repository)),
      this.api.onDidCloseRepository((repository) => this.removeRepository(repository))
    );
    this.repositoriesChanged.fire(this.getRepositoryPaths());
  }

  getRepositoryPaths(): string[] {
    return [...this.contexts.keys()];
  }

  getRepository(rootPath: string): GitRepository | undefined {
    return this.contexts.get(rootPath)?.repository ?? this.api.getRepository(vscode.Uri.file(rootPath)) ?? undefined;
  }

  getContext(rootPath: string): RepositoryContext | undefined {
    return this.contexts.get(rootPath);
  }

  private addRepository(repository: GitRepository): void {
    if (this.disposed) {
      return;
    }
    const root = repository.rootUri.fsPath;
    if (this.contexts.has(root)) {
      return;
    }

    const context = new RepositoryContext(root, repository);
    this.contexts.set(root, context);

    context.track(
      repository.state.onDidChange(() => {
        this.refreshCoordinator.schedule(root);
      })
    );

    void this.attachMetadataWatchers(context);
    this.repositoriesChanged.fire(this.getRepositoryPaths());
    this.refreshCoordinator.schedule(root);
  }

  private removeRepository(repository: GitRepository): void {
    const root = repository.rootUri.fsPath;
    const context = this.contexts.get(root);
    if (!context) {
      return;
    }
    this.contexts.delete(root);
    context.dispose();
    this.repositoriesChanged.fire(this.getRepositoryPaths());
    this.refreshCoordinator.schedule(root);
  }

  private async attachMetadataWatchers(context: RepositoryContext): Promise<void> {
    try {
      const output = await runGit(context.rootPath, [
        'rev-parse',
        '--absolute-git-dir',
        '--git-common-dir'
      ]);
      if (this.disposed || context.isDisposed || this.contexts.get(context.rootPath) !== context) {
        return;
      }

      const [rawGitDir, rawCommonDir] = output.split(/\r?\n/);
      const gitDir = rawGitDir ? path.resolve(context.rootPath, rawGitDir.trim()) : undefined;
      const commonGitDir = rawCommonDir ? path.resolve(context.rootPath, rawCommonDir.trim()) : gitDir;
      if (!gitDir || !commonGitDir) {
        return;
      }

      context.gitDir = gitDir;
      context.commonGitDir = commonGitDir;
      context.isWorktree = path.normalize(gitDir).toLowerCase() !== path.normalize(commonGitDir).toLowerCase();

      // Watch only ref and stash metadata not reliably emitted by the built-in Git API.
      const commonWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(
          vscode.Uri.file(commonGitDir),
          '{HEAD,packed-refs,refs/stash,refs/heads/**,refs/remotes/**}'
        )
      );
      this.registerWatcherEvents(context, commonWatcher);

      if (context.isWorktree) {
        const worktreeHeadWatcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(vscode.Uri.file(gitDir), 'HEAD')
        );
        this.registerWatcherEvents(context, worktreeHeadWatcher);
      }
    } catch {
      // Built-in Git API state events remain active even if metadata watcher setup fails.
    }
  }

  private registerWatcherEvents(context: RepositoryContext, watcher: vscode.FileSystemWatcher): void {
    const schedule = () => this.refreshCoordinator.schedule(context.rootPath);
    context.track(watcher);
    context.track(watcher.onDidChange(schedule));
    context.track(watcher.onDidCreate(schedule));
    context.track(watcher.onDidDelete(schedule));
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
    for (const context of this.contexts.values()) {
      context.dispose();
    }
    this.contexts.clear();
    this.repositoriesChanged.dispose();
  }
}

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export function createTemporaryRepository(parent = os.tmpdir()): string {
  const root = fs.mkdtempSync(path.join(parent, 'git-branch-stash-explorer-'));
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'tests@example.invalid']);
  git(root, ['config', 'user.name', 'Extension Tests']);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'initial\n');
  git(root, ['add', 'tracked.txt']);
  git(root, ['commit', '-q', '-m', 'initial']);
  return root;
}

export function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim();
}

export function createChildCommit(cwd: string, parent: string, message: string): string {
  const tree = git(cwd, ['rev-parse', `${parent}^{tree}`]);
  return git(cwd, [
    '-c', 'user.email=tests@example.invalid',
    '-c', 'user.name=Extension Tests',
    'commit-tree', tree, '-p', parent, '-m', message
  ]);
}

export function configureTrackingBranch(
  cwd: string,
  name: string,
  upstreamName: string,
  upstreamCommit?: string
): void {
  git(cwd, ['config', `branch.${name}.remote`, 'origin']);
  git(cwd, ['config', `branch.${name}.merge`, `refs/heads/${upstreamName}`]);
  if (upstreamCommit) {
    git(cwd, ['update-ref', `refs/remotes/origin/${upstreamName}`, upstreamCommit]);
  }
}

export function removeTemporaryRepository(root: string): void {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

import * as fs from 'fs';
import * as path from 'path';
import { runGit } from './gitRunner';

export type GitOperationState =
  | 'none'
  | 'merge'
  | 'rebase'
  | 'cherry-pick'
  | 'revert'
  | 'bisect';

const STATE_MARKERS: readonly { marker: string; state: Exclude<GitOperationState, 'none'> }[] = [
  { marker: 'MERGE_HEAD', state: 'merge' },
  { marker: 'rebase-merge', state: 'rebase' },
  { marker: 'rebase-apply', state: 'rebase' },
  { marker: 'CHERRY_PICK_HEAD', state: 'cherry-pick' },
  { marker: 'REVERT_HEAD', state: 'revert' },
  { marker: 'BISECT_LOG', state: 'bisect' }
];

export async function resolveGitDirectory(cwd: string): Promise<string> {
  const raw = await runGit(cwd, ['rev-parse', '--absolute-git-dir']);
  return path.resolve(cwd, raw.trim());
}

export async function detectGitOperationState(
  cwd: string,
  knownGitDir?: string
): Promise<GitOperationState> {
  const gitDir = knownGitDir ?? await resolveGitDirectory(cwd);
  for (const { marker, state } of STATE_MARKERS) {
    if (fs.existsSync(path.join(gitDir, marker))) {
      return state;
    }
  }
  return 'none';
}

export async function assertNoGitOperationInProgress(
  cwd: string,
  action: string,
  knownGitDir?: string
): Promise<void> {
  const state = await detectGitOperationState(cwd, knownGitDir);
  if (state !== 'none') {
    const label = state === 'cherry-pick' ? 'cherry-pick' : state;
    throw new Error(
      `Cannot ${action} while a ${label} is in progress. Complete or abort it manually first.`
    );
  }
}

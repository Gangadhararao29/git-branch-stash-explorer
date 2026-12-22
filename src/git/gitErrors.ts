import { GitExecutionError } from './gitRunner';

export type GitErrorKind =
  | 'conflict'
  | 'not-found'
  | 'permission-denied'
  | 'authentication'
  | 'diverged'
  | 'dirty-working-tree'
  | 'operation-in-progress'
  | 'cancelled'
  | 'timeout'
  | 'missing-git'
  | 'unknown';

export interface ClassifiedGitError {
  readonly kind: GitErrorKind;
  readonly message: string;
  readonly isWarning: boolean;
}

export function rawErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function classifyGitError(error: unknown): ClassifiedGitError {
  if (error instanceof GitExecutionError) {
    if (error.cancelled) {
      return { kind: 'cancelled', message: 'Operation was cancelled.', isWarning: true };
    }
    if (error.timedOut) {
      return { kind: 'timeout', message: error.message, isWarning: true };
    }
    if (error.systemCode === 'ENOENT') {
      return {
        kind: 'missing-git',
        message: 'Git executable was not found. Ensure Git is installed and available on PATH.',
        isWarning: false
      };
    }
  }

  const text = rawErrorMessage(error);
  const lower = text.toLowerCase();

  if (/enoent|spawn git/i.test(text)) {
    return {
      kind: 'missing-git',
      message: 'Git executable was not found. Ensure Git is installed and available on PATH.',
      isWarning: false
    };
  }

  if (
    /merge_head|rebase-merge|rebase-apply|cherry_pick_head|revert_head|bisect_log|already a rebase|merge in progress|rebase in progress|cherry-pick in progress|revert in progress|bisect in progress|unfinished merge|you have not concluded your/i.test(
      lower
    )
  ) {
    return {
      kind: 'operation-in-progress',
      message: `${text} Resolve or complete the in-progress Git operation manually.`,
      isWarning: true
    };
  }

  if (
    /your local changes to the following files would be overwritten|untracked working tree files would be overwritten|please commit your changes or stash them|cannot pull with rebase: you have unstaged changes|contains uncommitted changes/i.test(
      lower
    )
  ) {
    return {
      kind: 'dirty-working-tree',
      message: text,
      isWarning: true
    };
  }

  if (/conflict|could not apply|needs merge/i.test(lower) || (/\bunmerged\b/i.test(lower) && !/has unmerged changes/i.test(lower))) {
    return {
      kind: 'conflict',
      message: text,
      isWarning: true
    };
  }

  if (/not possible to fast-forward|have diverged|non-fast-forward/i.test(lower)) {
    return {
      kind: 'diverged',
      message: text,
      isWarning: true
    };
  }

  if (
    /authentication failed|could not read username|could not read password|invalid username or password|terminal prompts disabled|two-factor|2fa|bad credentials/i.test(
      lower
    )
  ) {
    return {
      kind: 'authentication',
      message: `Authentication failed: ${text}`,
      isWarning: false
    };
  }

  if (
    /permission denied|access is denied|eperm|eacces|unable to create '.*\.lock'|cannot lock ref/i.test(
      lower
    )
  ) {
    return {
      kind: 'permission-denied',
      message: text,
      isWarning: false
    };
  }

  if (
    /does not exist|no such ref|couldn't find remote ref|not found|unknown revision|did not match any file|no such branch|no longer exists/i.test(
      lower
    )
  ) {
    return {
      kind: 'not-found',
      message: text,
      isWarning: false
    };
  }

  return {
    kind: 'unknown',
    message: text,
    isWarning: false
  };
}

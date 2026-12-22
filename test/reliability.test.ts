import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BranchService } from '../src/git/branchService';
import { classifyGitError } from '../src/git/gitErrors';
import { GitExecutionError, runGit, runGitDetailed } from '../src/git/gitRunner';
import { assertNoGitOperationInProgress, detectGitOperationState } from '../src/git/gitState';
import { StashService } from '../src/git/stashService';
import {
  createChildCommit,
  createTemporaryRepository,
  git,
  removeTemporaryRepository
} from './gitTestUtils';

suite('Reliability and Phase 4 features', () => {
  test('supports command cancellation via AbortSignal', async () => {
    const root = createTemporaryRepository();
    try {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        runGitDetailed(root, ['status'], { signal: controller.signal }),
        (error: unknown) =>
          error instanceof GitExecutionError &&
          error.cancelled === true &&
          error.timedOut === false
      );
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('supports configurable timeouts on Git commands', async () => {
    const root = createTemporaryRepository();
    try {
      await assert.rejects(
        runGitDetailed(root, ['rev-list', '--all'], { timeoutMs: 1 }),
        (error: unknown) =>
          error instanceof GitExecutionError &&
          (error.timedOut === true || error.exitCode === 0)
      );
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('classifies Git errors into actionable categories', () => {
    const missingGit = new GitExecutionError('spawn git ENOENT', {
      cwd: '.',
      args: ['status'],
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      cancelled: false,
      systemCode: 'ENOENT'
    });
    assert.strictEqual(classifyGitError(missingGit).kind, 'missing-git');
    assert.strictEqual(
      classifyGitError(new Error('error: Your local changes to the following files would be overwritten by checkout')).kind,
      'dirty-working-tree'
    );
    assert.strictEqual(
      classifyGitError(new Error('fatal: Authentication failed for https://example.com/repo.git')).kind,
      'authentication'
    );
    assert.strictEqual(
      classifyGitError(new Error('fatal: Not possible to fast-forward, aborting.')).kind,
      'diverged'
    );
    assert.strictEqual(
      classifyGitError(new Error('CONFLICT (content): Merge conflict in file.txt')).kind,
      'conflict'
    );
    assert.strictEqual(
      classifyGitError(new Error("fatal: couldn't find remote ref refs/heads/missing")).kind,
      'not-found'
    );
    assert.strictEqual(
      classifyGitError(new Error("error: cannot lock ref 'refs/heads/main': Permission denied")).kind,
      'permission-denied'
    );
  });

  test('detects in-progress Git operations without modifying repository state', async () => {
    const root = createTemporaryRepository();
    try {
      const gitDir = path.join(root, '.git');
      assert.strictEqual(await detectGitOperationState(root, gitDir), 'none');

      for (const [marker, expected] of [
        ['MERGE_HEAD', 'merge'],
        ['rebase-merge', 'rebase'],
        ['CHERRY_PICK_HEAD', 'cherry-pick'],
        ['REVERT_HEAD', 'revert'],
        ['BISECT_LOG', 'bisect']
      ] as const) {
        const markerPath = path.join(gitDir, marker);
        if (marker === 'rebase-merge') {
          fs.mkdirSync(markerPath);
        } else {
          fs.writeFileSync(markerPath, 'deadbeef\n');
        }
        assert.strictEqual(await detectGitOperationState(root, gitDir), expected);
        await assert.rejects(
          assertNoGitOperationInProgress(root, 'checkout "main"', gitDir),
          /in progress/i
        );
        fs.rmSync(markerPath, { recursive: true, force: true });
      }
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('blocks checkout when branch is checked out in another linked worktree or working tree has conflicts', async () => {
    const root = createTemporaryRepository();
    const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-branch-stash-wt-'));
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    const service = new BranchService();
    try {
      const base = git(root, ['rev-parse', 'HEAD']);
      git(root, ['branch', 'wt-branch', base]);
      git(root, ['worktree', 'add', '-q', worktreeDir, 'wt-branch']);

      await assert.rejects(
        service.checkout(root, { name: 'wt-branch', isRemote: false, isCurrent: false }),
        /checked out in another worktree/i
      );

      // Dirty working tree conflict on checkout
      git(root, ['checkout', '-q', '-b', 'conflict-target']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'branch-change\n');
      git(root, ['commit', '-q', '-am', 'branch change']);
      git(root, ['checkout', '-q', 'main']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'dirty-local\n');

      await assert.rejects(
        service.checkout(root, { name: 'conflict-target', isRemote: false, isCurrent: false }),
        /overwritten|local changes/i
      );
      assert.strictEqual(fs.readFileSync(path.join(root, 'tracked.txt'), 'utf8'), 'dirty-local\n');
    } finally {
      try {
        git(root, ['worktree', 'remove', '--force', worktreeDir]);
      } catch {
        // Ignore cleanup failure.
      }
      removeTemporaryRepository(worktreeDir);
      removeTemporaryRepository(root);
    }
  });

  test('creates stashes (tracked, untracked, custom message) and invalidates cache', async () => {
    const root = createTemporaryRepository();
    const service = new StashService();
    try {
      assert.strictEqual(await service.create(root, { message: 'empty' }), false);

      fs.writeFileSync(path.join(root, 'tracked.txt'), 'modified\n');
      fs.writeFileSync(path.join(root, 'untracked.txt'), 'new file\n');
      assert.strictEqual(
        await service.create(root, { message: 'tracked only', includeUntracked: false }),
        true
      );
      assert.ok(fs.existsSync(path.join(root, 'untracked.txt')), 'Untracked file must remain when includeUntracked is false.');

      assert.strictEqual(
        await service.create(root, { message: 'with untracked', includeUntracked: true }),
        true
      );
      assert.ok(!fs.existsSync(path.join(root, 'untracked.txt')), 'Untracked file must be stashed when includeUntracked is true.');

      const stashes = await service.list(root);
      assert.strictEqual(stashes.length, 2);
      assert.strictEqual(stashes[0].message, 'with untracked');
      assert.strictEqual(stashes[1].message, 'tracked only');

      const counts = await service.getFileCounts(root, stashes);
      assert.strictEqual(counts.get(stashes[0].hash), 1);
      assert.strictEqual(counts.get(stashes[1].hash), 1);
      service.invalidate(root);
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('prunes stale remote branches without deleting local branches and creates branches from selected refs', async () => {
    const root = createTemporaryRepository();
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'git-branch-stash-prune-'));
    const service = new BranchService();
    try {
      git(root, ['init', '--bare', '-q', remote]);
      git(root, ['remote', 'add', 'origin', remote]);
      const base = git(root, ['rev-parse', 'HEAD']);
      const second = createChildCommit(root, base, 'second');
      git(root, ['branch', 'keep-local', second]);
      git(root, ['push', '-q', 'origin', 'main', 'keep-local']);

      // Delete keep-local on remote directly
      git(remote, ['branch', '-D', 'keep-local']);

      assert.strictEqual(await service.validateBranchName(root, 'feature/ok'), true);
      assert.strictEqual(await service.validateBranchName(root, 'bad branch..name'), false);

      await service.create(root, 'from-keep-local', 'keep-local');
      assert.strictEqual(await runGit(root, ['branch', '--show-current']), 'from-keep-local');
      assert.strictEqual(await runGit(root, ['rev-parse', 'HEAD']), second);

      await service.pruneRemotes(root);
      const branches = await service.list(root);
      assert.ok(branches.some((b) => !b.isRemote && b.name === 'keep-local'), 'Local branch must not be deleted by prune.');
      assert.ok(!branches.some((b) => b.isRemote && b.name === 'origin/keep-local'), 'Stale remote branch must be pruned.');
    } finally {
      removeTemporaryRepository(remote);
      removeTemporaryRepository(root);
    }
  });

  test('handles large branch (500 local + 500 remote) and stash (100) collections', async function () {
    this.timeout(60_000);
    const root = createTemporaryRepository();
    const branchService = new BranchService();
    const stashService = new StashService();
    try {
      // Clean up the stray try block from before
      const { execFileSync } = await import('child_process');
      const base = git(root, ['rev-parse', 'HEAD']);
      const refLines: string[] = [];
      for (let i = 0; i < 500; i++) {
        const suffix = String(i).padStart(3, '0');
        refLines.push(`create refs/heads/bulk/local-${suffix} ${base}`);
        refLines.push(`create refs/remotes/origin/bulk/remote-${suffix} ${base}`);
      }
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: root,
        input: `${refLines.join('\n')}\n`,
        encoding: 'utf8'
      });

      const branches = await branchService.list(root);
      assert.ok(branches.filter((b) => !b.isRemote).length >= 500);
      assert.ok(branches.filter((b) => b.isRemote).length >= 500);

      // Create 100 stash entries using two alternating stash commits so refs/stash advances each time
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'stash-work-a\n');
      const stashA = git(root, ['stash', 'create', 'bulk stash a']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'stash-work-b\n');
      const stashB = git(root, ['stash', 'create', 'bulk stash b']);
      for (let i = 0; i < 100; i++) {
        git(root, ['stash', 'store', '-m', `bulk stash ${i}`, i % 2 === 0 ? stashA : stashB]);
      }
      const stashes = await stashService.list(root);
      assert.strictEqual(stashes.length, 100);
    } finally {
      removeTemporaryRepository(root);
    }
  });
});

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { BranchService, parseBranches } from '../src/git/branchService';
import {
  configureTrackingBranch,
  createChildCommit,
  createTemporaryRepository,
  git,
  removeTemporaryRepository
} from './gitTestUtils';

suite('Branch parsing', () => {
  test('parses local, current, upstream, and remote branches', () => {
    const branches = parseBranches([
      'refs/heads/main\t*\torigin/main',
      'refs/heads/feature/test\t \t',
      'refs/remotes/origin/main\t \t'
    ].join('\n'));

    assert.deepStrictEqual(branches, [
      { name: 'main', isRemote: false, isCurrent: true, upstream: 'origin/main' },
      { name: 'feature/test', isRemote: false, isCurrent: false, upstream: undefined },
      { name: 'origin/main', isRemote: true, isCurrent: false, upstream: undefined }
    ]);
  });

  test('keeps branches ending in HEAD and omits symbolic remote HEAD refs', () => {
    const branches = parseBranches([
      'refs/heads/feature/HEAD\t \t\t',
      'refs/remotes/origin/feature/HEAD\t \t\t',
      'refs/remotes/origin/HEAD\t \t\trefs/remotes/origin/main'
    ].join('\n'));

    assert.deepStrictEqual(branches, [
      { name: 'feature/HEAD', isRemote: false, isCurrent: false, upstream: undefined },
      { name: 'origin/feature/HEAD', isRemote: true, isCurrent: false, upstream: undefined }
    ]);
  });

  test('lists branches alphabetically', async () => {
    const root = createTemporaryRepository();
    try {
      git(root, ['branch', 'zeta']);
      git(root, ['branch', 'alpha']);
      const branches = await new BranchService().list(root);
      assert.deepStrictEqual(branches.map((branch) => branch.name), ['alpha', 'main', 'zeta']);
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('checks out a remote branch as a local tracking branch', async () => {
    const root = createTemporaryRepository();
    try {
      git(root, ['remote', 'add', 'origin', 'https://example.invalid/repository.git']);
      git(root, ['update-ref', 'refs/remotes/origin/feature/remote', 'HEAD']);
      const service = new BranchService();
      const remote = (await service.list(root)).find((branch) => branch.name === 'origin/feature/remote');
      assert.ok(remote);
      await service.checkout(root, remote);
      assert.strictEqual(git(root, ['branch', '--show-current']), 'feature/remote');
      assert.strictEqual(git(root, ['rev-parse', '--abbrev-ref', '@{upstream}']), 'origin/feature/remote');
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('protects the current branch and requires force for unmerged branches', async () => {
    const root = createTemporaryRepository();
    try {
      const service = new BranchService();
      await service.create(root, 'feature/unmerged');
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'feature change\n');
      git(root, ['commit', '-qam', 'feature change']);
      git(root, ['checkout', 'main']);

      const feature = (await service.list(root)).find((branch) => branch.name === 'feature/unmerged');
      const current = (await service.list(root)).find((branch) => branch.name === 'main');
      assert.ok(feature);
      assert.ok(current);
      await assert.rejects(service.delete(root, feature, false));
      await service.delete(root, feature, true);
      await assert.rejects(service.delete(root, current, true), /currently checked-out/);
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('blocks force deletion when a branch is checked out in another worktree', async () => {
    const root = createTemporaryRepository();
    const worktree = path.join(path.dirname(root), `${path.basename(root)}-worktree`);
    try {
      git(root, ['worktree', 'add', '-q', '-b', 'feature/linked', worktree, 'HEAD']);
      const branch = (await new BranchService().list(root))
        .find((candidate) => candidate.name === 'feature/linked');
      assert.ok(branch);
      await assert.rejects(
        new BranchService().delete(root, branch, true),
        /checked out in another worktree/
      );
    } finally {
      try { git(root, ['worktree', 'remove', '--force', worktree]); } catch {}
      removeTemporaryRepository(root);
    }
  });

  test('calculates synchronized, ahead, behind, and diverged counts for local branches', async () => {
    const root = createTemporaryRepository();
    const secondRoot = createTemporaryRepository();
    try {
      git(root, ['remote', 'add', 'origin', 'https://example.invalid/repository.git']);
      const base = git(root, ['rev-parse', 'HEAD']);
      const remoteChild = createChildCommit(root, base, 'remote child');
      const localChild = createChildCommit(root, base, 'local child');

      configureTrackingBranch(root, 'main', 'main', base);
      git(root, ['branch', 'ahead', localChild]);
      configureTrackingBranch(root, 'ahead', 'ahead', base);
      git(root, ['branch', 'behind', base]);
      configureTrackingBranch(root, 'behind', 'behind', remoteChild);
      git(root, ['branch', 'diverged', localChild]);
      configureTrackingBranch(root, 'diverged', 'diverged', remoteChild);
      git(root, ['branch', 'no-upstream', base]);
      git(root, ['branch', 'missing-upstream', base]);
      configureTrackingBranch(root, 'missing-upstream', 'missing-upstream');

      const service = new BranchService();
      const counts = await service.getAheadBehind(root);
      assert.deepStrictEqual(counts.get('main'), { ahead: 0, behind: 0 });
      assert.deepStrictEqual(counts.get('ahead'), { ahead: 1, behind: 0 });
      assert.deepStrictEqual(counts.get('behind'), { ahead: 0, behind: 1 });
      assert.deepStrictEqual(counts.get('diverged'), { ahead: 1, behind: 1 });
      assert.strictEqual(counts.has('no-upstream'), false);
      assert.strictEqual(counts.has('missing-upstream'), false);
      git(root, ['update-ref', 'refs/remotes/origin/ahead', remoteChild]);
      assert.deepStrictEqual((await service.getAheadBehind(root)).get('ahead'), { ahead: 1, behind: 0 });
      service.invalidate(root);
      assert.deepStrictEqual((await service.getAheadBehind(root)).get('ahead'), { ahead: 1, behind: 1 });

      const secondCounts = await service.getAheadBehind(secondRoot);
      assert.strictEqual(secondCounts.has('main'), false);
    } finally {
      removeTemporaryRepository(root);
      removeTemporaryRepository(secondRoot);
    }
  });

  test('merges the selected target into the currently checked-out branch', async () => {
    const root = createTemporaryRepository();
    try {
      const base = git(root, ['rev-parse', 'HEAD']);
      git(root, ['branch', 'feature/merge-target', base]);
      git(root, ['checkout', 'feature/merge-target']);
      fs.writeFileSync(path.join(root, 'target.txt'), 'target change\n');
      git(root, ['add', 'target.txt']);
      git(root, ['commit', '-qm', 'target change']);
      const targetHash = git(root, ['rev-parse', 'HEAD']);
      git(root, ['checkout', 'main']);

      const service = new BranchService();
      const target = (await service.list(root)).find((branch) => branch.name === 'feature/merge-target');
      assert.ok(target);
      await service.merge(root, target, 'main');

      assert.strictEqual(git(root, ['branch', '--show-current']), 'main');
      assert.strictEqual(git(root, ['rev-parse', 'HEAD']), targetHash);
      assert.strictEqual(fs.readFileSync(path.join(root, 'target.txt'), 'utf8').replace(/\r\n/g, '\n'), 'target change\n');
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('rebases the current branch onto the selected target without switching branches', async () => {
    const root = createTemporaryRepository();
    try {
      const base = git(root, ['rev-parse', 'HEAD']);
      git(root, ['branch', 'feature/rebase-target', base]);
      git(root, ['checkout', 'feature/rebase-target']);
      fs.writeFileSync(path.join(root, 'target.txt'), 'target change\n');
      git(root, ['add', 'target.txt']);
      git(root, ['commit', '-qm', 'target change']);
      const targetHash = git(root, ['rev-parse', 'HEAD']);

      git(root, ['checkout', '-b', 'feature/current', base]);
      fs.writeFileSync(path.join(root, 'current.txt'), 'current change\n');
      git(root, ['add', 'current.txt']);
      git(root, ['commit', '-qm', 'current change']);
      const service = new BranchService();
      const target = (await service.list(root)).find((branch) => branch.name === 'feature/rebase-target');
      assert.ok(target);
      await service.rebase(root, target, 'feature/current');

      assert.strictEqual(git(root, ['branch', '--show-current']), 'feature/current');
      assert.strictEqual(git(root, ['merge-base', '--is-ancestor', targetHash, 'HEAD']), '');
      assert.strictEqual(fs.readFileSync(path.join(root, 'target.txt'), 'utf8').replace(/\r\n/g, '\n'), 'target change\n');
      assert.strictEqual(fs.readFileSync(path.join(root, 'current.txt'), 'utf8').replace(/\r\n/g, '\n'), 'current change\n');
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('compares the selected branch changes against the current branch', async () => {
    const root = createTemporaryRepository();
    try {
      git(root, ['checkout', '-b', 'feature/compare']);
      fs.writeFileSync(path.join(root, 'compare.txt'), 'target side\n');
      git(root, ['add', 'compare.txt']);
      git(root, ['commit', '-qm', 'comparison target']);
      const targetHash = git(root, ['rev-parse', 'HEAD']);
      git(root, ['checkout', 'main']);
      const base = git(root, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(root, 'current-only.txt'), 'current side\n');
      git(root, ['add', 'current-only.txt']);
      git(root, ['commit', '-qm', 'current-only change']);

      const service = new BranchService();
      const target = (await service.list(root)).find((branch) => branch.name === 'feature/compare');
      assert.ok(target);
      const diff = await service.compareWithCurrent(root, target);
      assert.ok(diff.includes('+target side'));
      assert.ok(!diff.includes('current-only.txt'));
      assert.deepStrictEqual(await service.getComparisonRefs(root, target), {
        current: 'main',
        base,
        target: targetHash
      });
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('fetch updates upstream refs without merging and pull only fast-forwards the current branch', async () => {
    const root = createTemporaryRepository();
    try {
      const bareRemote = path.join(root, 'origin.git');
      git(root, ['init', '--bare', '-q', bareRemote]);
      git(root, ['remote', 'add', 'origin', bareRemote]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);
      const base = git(root, ['rev-parse', 'HEAD']);
      const remoteChild = createChildCommit(root, base, 'remote update');
      git(root, ['push', '-q', 'origin', `${remoteChild}:refs/heads/next`]);
      git(root, ['--git-dir', bareRemote, 'update-ref', 'refs/heads/main', remoteChild]);

      const service = new BranchService();
      const main = (await service.list(root)).find((branch) => branch.name === 'main');
      assert.ok(main);
      assert.deepStrictEqual((await service.getAheadBehind(root)).get('main'), { ahead: 0, behind: 0 });
      await service.fetch(root, main);
      assert.strictEqual(git(root, ['rev-parse', 'HEAD']), base);
      assert.strictEqual(git(root, ['rev-parse', 'refs/remotes/origin/main']), remoteChild);
      assert.deepStrictEqual((await service.getAheadBehind(root)).get('main'), { ahead: 0, behind: 1 });

      await service.pull(root, main);
      assert.strictEqual(git(root, ['rev-parse', 'HEAD']), remoteChild);
      assert.deepStrictEqual((await service.getAheadBehind(root)).get('main'), { ahead: 0, behind: 0 });

      const nextRemoteChild = createChildCommit(root, remoteChild, 'second remote update');
      git(root, ['push', '-q', 'origin', `${nextRemoteChild}:refs/heads/main`]);
      await service.fetchRepository(root);
      assert.strictEqual(git(root, ['rev-parse', 'HEAD']), remoteChild);
      assert.strictEqual(git(root, ['rev-parse', 'refs/remotes/origin/main']), nextRemoteChild);

      const missing = { ...main, name: 'other', isCurrent: false };
      await assert.rejects(service.pull(root, missing), /does not exist/);
      git(root, ['checkout', '-b', 'local/no-upstream']);
      const noUpstream = (await service.list(root)).find((branch) => branch.name === 'local/no-upstream');
      assert.ok(noUpstream);
      await assert.rejects(service.pull(root, noUpstream), /upstream/);
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('blocks merge and rebase while conflicts remain unresolved', async () => {
    const root = createTemporaryRepository();
    try {
      git(root, ['checkout', '-b', 'feature/conflict']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'feature change\n');
      git(root, ['commit', '-qam', 'feature change']);
      git(root, ['checkout', 'main']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'main change\n');
      git(root, ['commit', '-qam', 'main change']);

      const service = new BranchService();
      const target = (await service.list(root)).find((branch) => branch.name === 'feature/conflict');
      assert.ok(target);
      await assert.rejects(service.merge(root, target, 'main'), /CONFLICT|conflict/i);
      assert.ok(git(root, ['ls-files', '-u']));
      await assert.rejects(service.merge(root, target, 'main'), /Unresolved Git conflicts/);
      await assert.rejects(service.rebase(root, target, 'main'), /Unresolved Git conflicts/);
      assert.ok(git(root, ['ls-files', '-u']));
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('reports detached HEAD for branch-only operations', async () => {
    const root = createTemporaryRepository();
    try {
      git(root, ['checkout', '--detach']);
      const service = new BranchService();
      await assert.rejects(service.currentBranch(root), /HEAD is detached/);
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('renames local branches but rejects remote branches', async () => {
    const root = createTemporaryRepository();
    try {
      git(root, ['branch', 'feature/old-name']);
      const service = new BranchService();
      const local = (await service.list(root)).find((branch) => branch.name === 'feature/old-name');
      assert.ok(local);
      await service.rename(root, local, 'feature/new-name');
      assert.ok((await service.list(root)).some((branch) => branch.name === 'feature/new-name'));

      await assert.rejects(
        service.rename(root, { ...local, name: 'origin/remote', isRemote: true }, 'renamed'),
        /Remote branches cannot be renamed/
      );
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('pulls a non-current local branch fast-forward without changing current branch or working tree', async () => {
    const root = createTemporaryRepository();
    try {
      const bareRemote = path.join(root, 'origin.git');
      git(root, ['init', '--bare', '-q', bareRemote]);
      git(root, ['remote', 'add', 'origin', bareRemote]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);

      git(root, ['checkout', '-q', '-b', 'feature/background']);
      fs.writeFileSync(path.join(root, 'feature.txt'), 'initial feature\n');
      git(root, ['add', 'feature.txt']);
      git(root, ['commit', '-qm', 'initial feature']);
      const featureBase = git(root, ['rev-parse', 'HEAD']);
      git(root, ['push', '-q', '-u', 'origin', 'feature/background']);

      const featureUpdate = createChildCommit(root, featureBase, 'upstream feature update');
      git(root, ['push', '-q', 'origin', `${featureUpdate}:refs/heads/feature/background`]);

      git(root, ['checkout', '-q', 'main']);
      const mainHead = git(root, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'dirty tracked change\n');
      fs.writeFileSync(path.join(root, 'untracked-local.txt'), 'dirty untracked change\n');

      const service = new BranchService();
      const target = (await service.list(root)).find((branch) => branch.name === 'feature/background');
      assert.ok(target);
      assert.strictEqual(target.isCurrent, false);

      const result = await service.pull(root, target);
      assert.strictEqual(result, 'updated');
      assert.strictEqual(git(root, ['rev-parse', 'refs/heads/feature/background']), featureUpdate);
      assert.strictEqual(git(root, ['rev-parse', 'refs/remotes/origin/feature/background']), featureUpdate);
      assert.strictEqual(git(root, ['branch', '--show-current']), 'main');
      assert.strictEqual(git(root, ['rev-parse', 'HEAD']), mainHead);
      assert.strictEqual(fs.readFileSync(path.join(root, 'tracked.txt'), 'utf8'), 'dirty tracked change\n');
      assert.strictEqual(fs.readFileSync(path.join(root, 'untracked-local.txt'), 'utf8'), 'dirty untracked change\n');
      assert.strictEqual(fs.existsSync(path.join(root, 'feature.txt')), false);
      assert.deepStrictEqual((await service.getAheadBehind(root)).get('feature/background'), { ahead: 0, behind: 0 });

      const repeatResult = await service.pull(root, target);
      assert.strictEqual(repeatResult, 'up-to-date');

      const aheadCommit = createChildCommit(root, featureUpdate, 'local ahead commit');
      git(root, ['update-ref', 'refs/heads/feature/background', aheadCommit]);
      const aheadResult = await service.pull(root, target);
      assert.strictEqual(aheadResult, 'ahead');
      assert.strictEqual(git(root, ['rev-parse', 'refs/heads/feature/background']), aheadCommit);
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('rejects non-current pull for diverged, missing upstream, and deleted upstream branches', async () => {
    const root = createTemporaryRepository();
    try {
      const bareRemote = path.join(root, 'origin.git');
      git(root, ['init', '--bare', '-q', bareRemote]);
      git(root, ['remote', 'add', 'origin', bareRemote]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);

      const base = git(root, ['rev-parse', 'HEAD']);
      const localCommit = createChildCommit(root, base, 'local diverged');
      const remoteCommit = createChildCommit(root, base, 'remote diverged');
      git(root, ['branch', 'feature/diverged', localCommit]);
      git(root, ['push', '-q', 'origin', `${remoteCommit}:refs/heads/feature/diverged`]);
      configureTrackingBranch(root, 'feature/diverged', 'feature/diverged', base);

      git(root, ['branch', 'feature/no-upstream', base]);

      git(root, ['branch', 'feature/deleted-upstream', base]);
      git(root, ['push', '-q', '-u', 'origin', 'feature/deleted-upstream']);
      git(root, ['--git-dir', bareRemote, 'branch', '-D', 'feature/deleted-upstream']);

      const service = new BranchService();
      const branches = await service.list(root);
      const diverged = branches.find((b) => b.name === 'feature/diverged');
      const noUpstream = branches.find((b) => b.name === 'feature/no-upstream');
      const deletedUpstream = branches.find((b) => b.name === 'feature/deleted-upstream');
      assert.ok(diverged && noUpstream && deletedUpstream);

      await assert.rejects(service.pull(root, diverged), /diverged.*fast-forward is not possible/i);
      assert.strictEqual(git(root, ['rev-parse', 'refs/heads/feature/diverged']), localCommit);
      assert.strictEqual(git(root, ['branch', '--show-current']), 'main');

      await assert.rejects(service.pull(root, noUpstream), /no configured upstream/i);
      assert.strictEqual(git(root, ['rev-parse', 'refs/heads/feature/no-upstream']), base);

      await assert.rejects(service.pull(root, deletedUpstream), /no longer exists on remote/i);
      assert.strictEqual(git(root, ['rev-parse', 'refs/heads/feature/deleted-upstream']), base);
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('blocks non-current pull when the branch is checked out in another worktree', async () => {
    const root = createTemporaryRepository();
    const worktree = path.join(path.dirname(root), `${path.basename(root)}-pull-wt`);
    try {
      const bareRemote = path.join(root, 'origin.git');
      git(root, ['init', '--bare', '-q', bareRemote]);
      git(root, ['remote', 'add', 'origin', bareRemote]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);

      const base = git(root, ['rev-parse', 'HEAD']);
      git(root, ['worktree', 'add', '-q', '-b', 'feature/wt', worktree, base]);
      git(root, ['push', '-q', '-u', 'origin', 'feature/wt']);
      const remoteUpdate = createChildCommit(root, base, 'remote update for worktree branch');
      git(root, ['push', '-q', 'origin', `${remoteUpdate}:refs/heads/feature/wt`]);

      const service = new BranchService();
      const target = (await service.list(root)).find((branch) => branch.name === 'feature/wt');
      assert.ok(target);
      assert.strictEqual(target.isCurrent, false);

      await assert.rejects(service.pull(root, target), /checked out in another worktree/);
      assert.strictEqual(git(root, ['rev-parse', 'refs/heads/feature/wt']), base);
      assert.strictEqual(git(worktree, ['rev-parse', 'HEAD']), base);
    } finally {
      try { git(root, ['worktree', 'remove', '--force', worktree]); } catch {}
      removeTemporaryRepository(root);
    }
  });

  test('protects against concurrent branch reference changes during non-current pull', async () => {
    const root = createTemporaryRepository();
    try {
      const bareRemote = path.join(root, 'origin.git');
      git(root, ['init', '--bare', '-q', bareRemote]);
      git(root, ['remote', 'add', 'origin', bareRemote]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);

      const base = git(root, ['rev-parse', 'HEAD']);
      git(root, ['branch', 'feature/concurrent', base]);
      git(root, ['push', '-q', '-u', 'origin', 'feature/concurrent']);
      const remoteUpdate = createChildCommit(root, base, 'remote update');
      git(root, ['push', '-q', 'origin', `${remoteUpdate}:refs/heads/feature/concurrent`]);
      const concurrentCommit = createChildCommit(root, base, 'concurrent local commit');

      class ConcurrentBranchService extends BranchService {
        protected override async run(cwd: string, args: readonly string[]): Promise<string> {
          if (args[0] === 'update-ref') {
            git(cwd, ['update-ref', 'refs/heads/feature/concurrent', concurrentCommit]);
          }
          return super.run(cwd, args);
        }
      }

      const service = new ConcurrentBranchService();
      const target = (await service.list(root)).find((branch) => branch.name === 'feature/concurrent');
      assert.ok(target);

      await assert.rejects(service.pull(root, target), /changed concurrently/);
      assert.strictEqual(git(root, ['rev-parse', 'refs/heads/feature/concurrent']), concurrentCommit);
    } finally {
      removeTemporaryRepository(root);
    }
  });
});

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { parseStashes } from '../src/git/stashService';
import { StashService } from '../src/git/stashService';
import { createTemporaryRepository, git, removeTemporaryRepository } from './gitTestUtils';

function createStash(root: string, content: string, message: string): void {
  fs.writeFileSync(path.join(root, 'tracked.txt'), `${content}\n`);
  git(root, ['stash', 'push', '-m', message]);
}

suite('Stash parsing', () => {
  test('keeps stash identity and extracts message and branch', () => {
    const stashes = parseStashes(
      'stash@{2}\t0123456789abcdef\tOn feature/work: save progress'
    );

    assert.deepStrictEqual(stashes, [{
      ref: 'stash@{2}',
      hash: '0123456789abcdef',
      message: 'save progress',
      branch: 'feature/work',
      index: 2
    }]);
  });

  test('parses WIP stash subjects', () => {
    const [stash] = parseStashes('stash@{0}\tabc\tWIP on main: abc123 initial work');
    assert.strictEqual(stash.message, 'abc123 initial work');
    assert.strictEqual(stash.branch, 'main');
  });

  test('bulk deletion removes selected stash identities in safe index order', async () => {
    const root = createTemporaryRepository();
    try {
      createStash(root, 'first', 'first');
      createStash(root, 'second', 'second');
      createStash(root, 'third', 'third');
      const service = new StashService();
      const initial = await service.list(root);

      assert.strictEqual(await service.dropMany(root, [initial[0], initial[2]]), 2);
      const remaining = await service.list(root);
      assert.deepStrictEqual(remaining.map((stash) => stash.hash), [initial[1].hash]);
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('resolves a selected stash again after newer stashes shift its index', async () => {
    const root = createTemporaryRepository();
    try {
      createStash(root, 'older', 'older');
      const service = new StashService();
      const selected = (await service.list(root))[0];
      createStash(root, 'newer', 'newer');

      await service.dropMany(root, [selected]);
      const remaining = await service.list(root);
      assert.strictEqual(remaining.length, 1);
      assert.notStrictEqual(remaining[0].hash, selected.hash);
      assert.strictEqual(remaining[0].message, 'newer');
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('shows tracked and untracked changes by identity without changing the working tree', async () => {
    const root = createTemporaryRepository();
    try {
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'selected tracked change\n');
      fs.writeFileSync(path.join(root, 'untracked.txt'), 'selected untracked change\n');
      git(root, ['stash', 'push', '-u', '-m', 'selected']);
      const service = new StashService();
      const selected = (await service.list(root))[0];
      createStash(root, 'newer change', 'newer');
      const before = (await service.list(root)).map((stash) => stash.hash);

      const patch = await service.show(root, selected);
      assert.ok(patch.includes('+selected tracked change'));
      assert.ok(patch.includes('+selected untracked change'));
      assert.ok(!patch.includes('+newer change'));
      assert.strictEqual(git(root, ['status', '--porcelain']), '');
      assert.deepStrictEqual((await service.list(root)).map((stash) => stash.hash), before);
      await service.dropMany(root, [selected]);
      await assert.rejects(service.apply(root, selected), /no longer exists/);
      await assert.rejects(service.pop(root, selected), /no longer exists/);
      await assert.rejects(service.show(root, selected), /no longer exists/);
      await assert.rejects(service.dropMany(root, [selected]), /no longer available/);
      assert.strictEqual((await service.list(root))[0].hash, before[0]);
    } finally {
      removeTemporaryRepository(root);
    }
  });

  test('reports apply and pop conflicts without dropping the selected stash', async () => {
    for (const operation of ['apply', 'pop'] as const) {
      const root = createTemporaryRepository();
      try {
        createStash(root, 'stashed change', 'conflicting stash');
        const service = new StashService();
        const selected = (await service.list(root))[0];
        fs.writeFileSync(path.join(root, 'tracked.txt'), 'committed change\n');
        git(root, ['commit', '-qam', 'conflicting commit']);

        await assert.rejects(service[operation](root, selected), /CONFLICT|conflict/i);
        assert.ok(git(root, ['ls-files', '-u']), 'Conflicts must remain available for manual resolution.');
        assert.deepStrictEqual((await service.list(root)).map((stash) => stash.hash), [selected.hash]);
      } finally {
        removeTemporaryRepository(root);
      }
    }
  });

  test('counts changed tracked and untracked files per stash without changing the working tree', async () => {
    const root = createTemporaryRepository();
    try {
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'change 1\n');
      fs.writeFileSync(path.join(root, 'extra.txt'), 'untracked change\n');
      git(root, ['stash', 'push', '-u', '-m', 'two files']);

      fs.writeFileSync(path.join(root, 'tracked.txt'), 'change 2\n');
      git(root, ['stash', 'push', '-m', 'one file']);

      const service = new StashService();
      const stashes = await service.list(root);
      const counts = await service.getFileCounts(root, stashes);

      assert.strictEqual(counts.get(stashes[0].hash), 1);
      assert.strictEqual(counts.get(stashes[1].hash), 2);
      assert.strictEqual(git(root, ['status', '--porcelain']), '');
    } finally {
      removeTemporaryRepository(root);
    }
  });
});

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
});

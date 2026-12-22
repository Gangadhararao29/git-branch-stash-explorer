import { runGit } from './gitRunner';

export interface Stash {
  readonly ref: string;
  readonly hash: string;
  readonly message: string;
  readonly branch?: string;
  readonly index: number;
}

export class StashDropError extends Error {
  constructor(message: string, readonly deleted: number) {
    super(message);
    this.name = 'StashDropError';
  }
}

export function parseStashes(output: string): Stash[] {
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const [ref, hash, ...subjectParts] = line.split('\t');
    const subject = subjectParts.join('\t');
    const message = subject.replace(/^On [^:]+: /, '').replace(/^WIP on [^:]+: /, '');
    const branch = /^(?:On|WIP on) ([^:]+):/.exec(subject)?.[1];
    const index = Number(/\{(\d+)\}/.exec(ref)?.[1]);
    return { ref, hash, message, branch, index };
  });
}

export class StashService {
  private readonly fileCountCache = new Map<string, number>();

  protected run(cwd: string, args: readonly string[]): Promise<string> {
    return runGit(cwd, args);
  }

  invalidate(cwd?: string): void {
    if (!cwd) {
      this.fileCountCache.clear();
      return;
    }
    const prefix = `${cwd}\0`;
    for (const key of this.fileCountCache.keys()) {
      if (key.startsWith(prefix)) {
        this.fileCountCache.delete(key);
      }
    }
  }

  async list(cwd: string): Promise<Stash[]> {
    const output = await this.run(cwd, ['stash', 'list', '--format=%gd%x09%H%x09%gs']);
    const stashes = parseStashes(output);
    const prefix = `${cwd}\0`;
    const activeKeys = new Set(stashes.map((stash) => `${prefix}${stash.hash}`));
    for (const key of this.fileCountCache.keys()) {
      if (key.startsWith(prefix) && !activeKeys.has(key)) {
        this.fileCountCache.delete(key);
      }
    }
    return stashes;
  }

  async getFileCounts(cwd: string, stashes: readonly Stash[]): Promise<ReadonlyMap<string, number>> {
    const counts = new Map<string, number>();
    const pending: Stash[] = [];
    for (const stash of stashes) {
      const cacheKey = `${cwd}\0${stash.hash}`;
      const cached = this.fileCountCache.get(cacheKey);
      if (cached !== undefined) {
        counts.set(stash.hash, cached);
      } else {
        pending.push(stash);
      }
    }
    if (pending.length === 0) {
      return counts;
    }

    let next = 0;
    const workers = Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (next < pending.length) {
        const stash = pending[next++];
        try {
          const output = await this.run(cwd, [
            'stash',
            'show',
            '--name-only',
            '--include-untracked',
            '-z',
            stash.hash
          ]);
          const count = new Set(output.split('\0').filter(Boolean)).size;
          this.fileCountCache.set(`${cwd}\0${stash.hash}`, count);
          counts.set(stash.hash, count);
        } catch {
          // Skip stashes that no longer exist or cannot be inspected.
        }
      }
    });
    await Promise.all(workers);
    return counts;
  }

  private async resolve(cwd: string, stash: Stash): Promise<Stash> {
    const current = await this.list(cwd);
    const match = current.find((item) => item.hash === stash.hash);
    if (!match) {
      throw new Error(`Stash ${stash.ref} no longer exists or has changed.`);
    }
    return match;
  }

  async create(
    cwd: string,
    options: { readonly message?: string; readonly includeUntracked?: boolean } = {}
  ): Promise<boolean> {
    const args: string[] = ['stash', 'push'];
    if (options.includeUntracked) {
      args.push('--include-untracked');
    }
    if (options.message?.trim()) {
      args.push('-m', options.message.trim());
    }
    const output = await this.run(cwd, args);
    this.invalidate(cwd);
    return !/no local changes to save/i.test(output);
  }

  async apply(cwd: string, stash: Stash): Promise<void> {
    const current = await this.resolve(cwd, stash);
    await this.run(cwd, ['stash', 'apply', current.ref]);
  }

  async pop(cwd: string, stash: Stash): Promise<void> {
    const current = await this.resolve(cwd, stash);
    await this.run(cwd, ['stash', 'pop', current.ref]);
    this.fileCountCache.delete(`${cwd}\0${current.hash}`);
  }

  async show(cwd: string, stash: Stash): Promise<string> {
    const current = await this.resolve(cwd, stash);
    return this.run(cwd, ['stash', 'show', '--stat', '--patch', '--include-untracked', current.ref]);
  }

  async dropMany(cwd: string, selected: readonly Stash[]): Promise<number> {
    const initial = await this.list(cwd);
    const selectedHashes = new Set(selected.map((stash) => stash.hash));
    const targets = initial.filter((stash) => selectedHashes.has(stash.hash))
      .sort((a, b) => b.index - a.index);
    if (targets.length !== selectedHashes.size) {
      throw new Error('One or more selected stashes are no longer available.');
    }

    const expected = [...initial];
    let deleted = 0;
    for (const target of targets) {
      const current = await this.list(cwd);
      if (current.length !== expected.length ||
          current.some((stash, index) => stash.hash !== expected[index].hash)) {
        throw new StashDropError(
          'The stash list changed during deletion. Remaining stashes were left untouched.',
          deleted
        );
      }

      const currentTarget = current[target.index];
      if (!currentTarget || currentTarget.hash !== target.hash) {
        throw new StashDropError(
          'A selected stash moved unexpectedly. Remaining stashes were left untouched.',
          deleted
        );
      }
      try {
        await this.run(cwd, ['stash', 'drop', currentTarget.ref]);
      } catch (error) {
        throw new StashDropError(
          `Could not drop ${currentTarget.ref}: ${error instanceof Error ? error.message : String(error)}`,
          deleted
        );
      }
      this.fileCountCache.delete(`${cwd}\0${currentTarget.hash}`);
      deleted++;
      expected.splice(target.index, 1);
    }
    return deleted;
  }
}

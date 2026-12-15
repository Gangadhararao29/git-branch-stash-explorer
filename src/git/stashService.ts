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
  async list(cwd: string): Promise<Stash[]> {
    const output = await runGit(cwd, ['stash', 'list', '--format=%gd%x09%H%x09%gs']);
    return parseStashes(output);
  }

  private async resolve(cwd: string, stash: Stash): Promise<Stash> {
    const current = await this.list(cwd);
    const match = current.find((item) => item.hash === stash.hash);
    if (!match) {
      throw new Error(`Stash ${stash.ref} no longer exists or has changed.`);
    }
    return match;
  }

  async apply(cwd: string, stash: Stash): Promise<void> {
    const current = await this.resolve(cwd, stash);
    await runGit(cwd, ['stash', 'apply', current.ref]);
  }

  async pop(cwd: string, stash: Stash): Promise<void> {
    const current = await this.resolve(cwd, stash);
    await runGit(cwd, ['stash', 'pop', current.ref]);
  }

  async show(cwd: string, stash: Stash): Promise<string> {
    const current = await this.resolve(cwd, stash);
    return runGit(cwd, ['stash', 'show', '--stat', '--patch', '--include-untracked', current.ref]);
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
        await runGit(cwd, ['stash', 'drop', currentTarget.ref]);
      } catch (error) {
        throw new StashDropError(
          `Could not drop ${currentTarget.ref}: ${error instanceof Error ? error.message : String(error)}`,
          deleted
        );
      }
      deleted++;
      expected.splice(target.index, 1);
    }
    return deleted;
  }
}

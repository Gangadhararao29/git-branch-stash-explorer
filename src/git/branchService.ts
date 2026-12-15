import { runGit } from './gitRunner';

export interface Branch {
  readonly name: string;
  readonly isRemote: boolean;
  readonly isCurrent: boolean;
  readonly upstream?: string;
}

export interface AheadBehind {
  readonly ahead: number;
  readonly behind: number;
}

interface RefTrackingInfo {
  readonly name: string;
  readonly upstream?: string;
}

function parseAheadBehind(value: string): AheadBehind | undefined {
  const status = value.trim();
  if (!status) { return { ahead: 0, behind: 0 }; }
  if (status === '[gone]') { return undefined; }
  const ahead = /\bahead (\d+)/.exec(status);
  const behind = /\bbehind (\d+)/.exec(status);
  if (!ahead && !behind) { return undefined; }
  return {
    ahead: ahead ? Number(ahead[1]) : 0,
    behind: behind ? Number(behind[1]) : 0
  };
}

function parseRevListCounts(value: string): AheadBehind | undefined {
  const match = /^(\d+)\s+(\d+)$/.exec(value.trim());
  if (!match) { return undefined; }
  return { ahead: Number(match[1]), behind: Number(match[2]) };
}

function parseTrackingRefs(output: string): RefTrackingInfo[] {
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const [name, upstream] = line.split('\t');
    return {
      name,
      upstream: upstream || undefined
    };
  });
}

export function parseBranches(output: string): Branch[] {
  return output.split(/\r?\n/).filter(Boolean).flatMap((line) => {
    const [ref, head, upstream, symbolicRef] = line.split('\t');
    if (symbolicRef) { return []; }
    const isRemote = ref.startsWith('refs/remotes/');
    const name = ref.replace(/^refs\/(?:heads|remotes)\//, '');
    return [{
      name,
      isRemote,
      isCurrent: head === '*',
      upstream: upstream || undefined
    }];
  });
}

export class BranchService {
  private readonly aheadBehindCache = new Map<string, Promise<ReadonlyMap<string, AheadBehind>>>();

  invalidate(cwd?: string): void {
    if (cwd) {
      this.aheadBehindCache.delete(cwd);
    } else {
      this.aheadBehindCache.clear();
    }
  }

  getAheadBehind(cwd: string): Promise<ReadonlyMap<string, AheadBehind>> {
    const cached = this.aheadBehindCache.get(cwd);
    if (cached) { return cached; }

    const result = this.readAheadBehind(cwd);
    this.aheadBehindCache.set(cwd, result);
    void result.catch(() => {
      if (this.aheadBehindCache.get(cwd) === result) {
        this.aheadBehindCache.delete(cwd);
      }
    });
    return result;
  }

  private async readAheadBehind(cwd: string): Promise<ReadonlyMap<string, AheadBehind>> {
    const format = '%(refname:short)%09%(upstream:short)%09%(upstream:track)';
    try {
      const output = await runGit(cwd, ['for-each-ref', `--format=${format}`, 'refs/heads']);
      const counts = new Map<string, AheadBehind>();
      for (const line of output.split(/\r?\n/).filter(Boolean)) {
        const [name, upstream, trackingStatus] = line.split('\t');
        if (!upstream) { continue; }
        const parsed = parseAheadBehind(trackingStatus || '');
        if (parsed) { counts.set(name, parsed); }
      }
      return counts;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/upstream:track|unknown field|unknown format/i.test(message)) { throw error; }
      return this.readAheadBehindWithRevList(cwd);
    }
  }

  private async readAheadBehindWithRevList(cwd: string): Promise<ReadonlyMap<string, AheadBehind>> {
    const output = await runGit(cwd, [
      'for-each-ref',
      '--format=%(refname:short)%09%(upstream:short)',
      'refs/heads'
    ]);
    const trackingRefs = parseTrackingRefs(output)
      .filter((ref): ref is RefTrackingInfo & { upstream: string } =>
        Boolean(ref.upstream)
      );
    const counts = new Map<string, AheadBehind>();
    let next = 0;
    const workers = Array.from({ length: Math.min(4, trackingRefs.length) }, async () => {
      while (next < trackingRefs.length) {
        const ref = trackingRefs[next++];
        try {
          const count = await runGit(cwd, [
            'rev-list',
            '--left-right',
            '--count',
            `${ref.name}...${ref.name}@{upstream}`
          ]);
          const parsed = parseRevListCounts(count);
          if (parsed) { counts.set(ref.name, parsed); }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/needed a single revision|unknown revision|not a valid object name|no such branch|bad revision/i.test(message)) {
            throw error;
          }
        }
      }
    });
    await Promise.all(workers);
    return counts;
  }

  async list(cwd: string): Promise<Branch[]> {
    const output = await runGit(cwd, [
      'for-each-ref',
      '--format=%(refname)%09%(HEAD)%09%(upstream:short)%09%(symref)',
      'refs/heads',
      'refs/remotes'
    ]);
    return parseBranches(output)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }

  async checkout(cwd: string, branch: Branch): Promise<void> {
    try {
      await runGit(cwd, branch.isRemote
        ? ['checkout', '--track', branch.name]
        : ['checkout', branch.name]);
    } finally {
      this.invalidate(cwd);
    }
  }

  async fetch(cwd: string, branch: Branch): Promise<void> {
    try {
      let remote: string | undefined;
      if (branch.isRemote) {
        remote = branch.name.split('/')[0];
      } else if (branch.upstream) {
        remote = await runGit(cwd, ['config', '--get', `branch.${branch.name}.remote`]);
      }
      if (remote === '.') {
        throw new Error(`Branch ${branch.name} tracks a local branch and has no remote to fetch.`);
      }
      if (remote) {
        await runGit(cwd, ['fetch', remote]);
      } else {
        await runGit(cwd, ['fetch', '--all']);
      }
    } finally {
      this.invalidate(cwd);
    }
  }

  async fetchRepository(cwd: string): Promise<void> {
    try {
      await runGit(cwd, ['fetch', '--all']);
    } finally {
      this.invalidate(cwd);
    }
  }

  async pull(cwd: string, branch: Branch): Promise<void> {
    if (branch.isRemote) {
      throw new Error('Pull is available only for a checked-out local branch.');
    }
    try {
      const current = await this.currentBranch(cwd);
      if (current !== branch.name) {
        throw new Error(`Pull is only available for the checked-out branch (${current}).`);
      }
      await runGit(cwd, ['rev-parse', '--verify', '@{upstream}']);
      await runGit(cwd, ['pull', '--ff-only']);
    } finally {
      this.invalidate(cwd);
    }
  }

  async currentBranch(cwd: string): Promise<string> {
    const current = await runGit(cwd, ['branch', '--show-current']);
    if (!current) {
      throw new Error('HEAD is detached; this operation requires a checked-out local branch.');
    }
    return current;
  }

  private async assertNoUnmergedFiles(cwd: string): Promise<void> {
    const unmerged = await runGit(cwd, ['ls-files', '-u']);
    if (unmerged) {
      throw new Error('Unresolved Git conflicts are present. Resolve them before merging or rebasing.');
    }
  }

  async merge(cwd: string, target: Branch, expectedCurrent: string): Promise<void> {
    try {
      const current = await this.currentBranch(cwd);
      if (current !== expectedCurrent) {
        throw new Error(`The current branch changed from ${expectedCurrent} to ${current}; operation cancelled.`);
      }
      if (target.name === current && !target.isRemote) {
        throw new Error('Cannot merge the current branch into itself.');
      }
      await this.assertNoUnmergedFiles(cwd);
      await runGit(cwd, ['merge', '--', target.name]);
    } finally {
      this.invalidate(cwd);
    }
  }

  async rebase(cwd: string, target: Branch, expectedCurrent: string): Promise<void> {
    try {
      const current = await this.currentBranch(cwd);
      if (current !== expectedCurrent) {
        throw new Error(`The current branch changed from ${expectedCurrent} to ${current}; operation cancelled.`);
      }
      if (target.name === current && !target.isRemote) {
        throw new Error('Cannot rebase the current branch onto itself.');
      }
      await this.assertNoUnmergedFiles(cwd);
      await runGit(cwd, ['-c', 'rebase.autoStash=false', 'rebase', target.name]);
    } finally {
      this.invalidate(cwd);
    }
  }

  async rename(cwd: string, branch: Branch, newName: string): Promise<void> {
    if (branch.isRemote) {
      throw new Error('Remote branches cannot be renamed.');
    }
    try {
      await runGit(cwd, ['check-ref-format', '--branch', newName]);
      await runGit(cwd, ['branch', '--move', '--', branch.name, newName]);
    } finally {
      this.invalidate(cwd);
    }
  }

  async compareWithCurrent(cwd: string, target: Branch): Promise<string> {
    const current = await this.currentBranch(cwd);
    return runGit(cwd, [
      'diff',
      '--no-ext-diff',
      '--no-color',
      `${current}...${target.name}`
    ]);
  }

  async getComparisonRefs(cwd: string, target: Branch): Promise<{ current: string; base: string; target: string }> {
    const current = await this.currentBranch(cwd);
    const refs = await runGit(cwd, [
      'rev-parse',
      `refs/heads/${current}`,
      `refs/${target.isRemote ? 'remotes' : 'heads'}/${target.name}`
    ]);
    const [currentCommit, targetCommit] = refs.split(/\r?\n/);
    const base = await runGit(cwd, ['merge-base', currentCommit, targetCommit]);
    return { current, base, target: targetCommit };
  }

  async create(cwd: string, name: string): Promise<void> {
    try {
      await runGit(cwd, ['check-ref-format', '--branch', name]);
      await runGit(cwd, ['checkout', '-b', name]);
    } finally {
      this.invalidate(cwd);
    }
  }

  async delete(cwd: string, branch: Branch, force: boolean): Promise<void> {
    if (branch.isRemote) {
      throw new Error('Remote branches cannot be deleted from this view.');
    }
    try {
      const current = await runGit(cwd, ['branch', '--show-current']);
      if (branch.isCurrent || current === branch.name) {
        throw new Error('The currently checked-out branch cannot be deleted.');
      }
      const worktrees = await runGit(cwd, ['worktree', 'list', '--porcelain']);
      const checkedOutBranches = new Set(
        worktrees.split(/\r?\n/)
          .filter((line) => line.startsWith('branch refs/heads/'))
          .map((line) => line.slice('branch refs/heads/'.length))
      );
      if (checkedOutBranches.has(branch.name)) {
        throw new Error(`Branch ${branch.name} is checked out in another worktree and cannot be deleted.`);
      }
      await runGit(cwd, ['branch', force ? '-D' : '-d', '--', branch.name]);
    } finally {
      this.invalidate(cwd);
    }
  }
}

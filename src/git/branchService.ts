import * as path from 'path';
import { runGit } from './gitRunner';
import { assertNoGitOperationInProgress } from './gitState';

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

export type PullResult = 'updated' | 'up-to-date' | 'ahead';

interface RefTrackingInfo {
  readonly name: string;
  readonly upstream?: string;
}

interface UpstreamRefInfo {
  readonly fullRef?: string;
  readonly shortName?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseWorktreeBranches(output: string): Map<string, string> {
  const branches = new Map<string, string>();
  let currentWorktree = '';
  for (const line of output.split(/\r?\n/)) {
    if (!line) {
      currentWorktree = '';
      continue;
    }
    if (line.startsWith('worktree ')) {
      currentWorktree = line.slice('worktree '.length);
    } else if (line.startsWith('branch refs/heads/')) {
      branches.set(line.slice('branch refs/heads/'.length), currentWorktree);
    }
  }
  return branches;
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

  protected run(cwd: string, args: readonly string[]): Promise<string> {
    return runGit(cwd, args);
  }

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
      const output = await this.run(cwd, ['for-each-ref', `--format=${format}`, 'refs/heads']);
      const counts = new Map<string, AheadBehind>();
      for (const line of output.split(/\r?\n/).filter(Boolean)) {
        const [name, upstream, trackingStatus] = line.split('\t');
        if (!upstream) { continue; }
        const parsed = parseAheadBehind(trackingStatus || '');
        if (parsed) { counts.set(name, parsed); }
      }
      return counts;
    } catch (error) {
      const message = messageOf(error);
      if (!/upstream:track|unknown field|unknown format/i.test(message)) { throw error; }
      return this.readAheadBehindWithRevList(cwd);
    }
  }

  private async readAheadBehindWithRevList(cwd: string): Promise<ReadonlyMap<string, AheadBehind>> {
    const output = await this.run(cwd, [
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
          const count = await this.run(cwd, [
            'rev-list',
            '--left-right',
            '--count',
            `${ref.name}...${ref.name}@{upstream}`
          ]);
          const parsed = parseRevListCounts(count);
          if (parsed) { counts.set(ref.name, parsed); }
        } catch (error) {
          const message = messageOf(error);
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
    const output = await this.run(cwd, [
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
      await assertNoGitOperationInProgress(cwd, `checkout "${branch.name}"`);
      if (!branch.isRemote) {
        const worktreePath = await this.findCheckedOutWorktree(cwd, branch.name);
        if (worktreePath && !this.isSamePath(worktreePath, cwd)) {
          throw new Error(
            `Branch "${branch.name}" is already checked out in another worktree (${worktreePath}).`
          );
        }
      }
      await this.run(cwd, branch.isRemote
        ? ['checkout', '--track', branch.name]
        : ['checkout', branch.name]);
    } finally {
      this.invalidate(cwd);
    }
  }

  private isSamePath(a: string, b: string): boolean {
    const normA = path.resolve(a);
    const normB = path.resolve(b);
    return process.platform === 'win32'
      ? normA.toLowerCase() === normB.toLowerCase()
      : normA === normB;
  }

  private async readBranchConfig(cwd: string, branchName: string, key: 'remote' | 'merge'): Promise<string | undefined> {
    try {
      const value = await this.run(cwd, ['config', '--get', `branch.${branchName}.${key}`]);
      return value.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private async readUpstreamRefInfo(cwd: string, localRef: string): Promise<UpstreamRefInfo> {
    try {
      const output = await this.run(cwd, [
        'for-each-ref',
        '--format=%(upstream)%09%(upstream:short)',
        localRef
      ]);
      const [fullRef, shortName] = output.split('\t');
      return {
        fullRef: fullRef?.trim() || undefined,
        shortName: shortName?.trim() || undefined
      };
    } catch {
      return {};
    }
  }

  private async findCheckedOutWorktree(cwd: string, branchName: string): Promise<string | undefined> {
    const output = await this.run(cwd, ['worktree', 'list', '--porcelain']);
    return parseWorktreeBranches(output).get(branchName);
  }

  async fetch(cwd: string, branch: Branch): Promise<void> {
    try {
      let remote: string | undefined;
      if (branch.isRemote) {
        remote = branch.name.split('/')[0];
      } else if (branch.upstream) {
        remote = await this.readBranchConfig(cwd, branch.name, 'remote');
      }
      if (remote === '.') {
        throw new Error(`Branch ${branch.name} tracks a local branch and has no remote to fetch.`);
      }
      try {
        if (remote) {
          await this.run(cwd, ['fetch', remote]);
        } else {
          await this.run(cwd, ['fetch', '--all']);
        }
      } catch (error) {
        const target = remote ? `remote "${remote}"` : 'all remotes';
        throw new Error(`Could not fetch ${target} for "${branch.name}": ${messageOf(error)}`);
      }
    } finally {
      this.invalidate(cwd);
    }
  }

  async fetchRepository(cwd: string): Promise<void> {
    try {
      await this.run(cwd, ['fetch', '--all']);
    } catch (error) {
      throw new Error(`Could not fetch all remotes: ${messageOf(error)}`);
    } finally {
      this.invalidate(cwd);
    }
  }

  async pruneRemotes(cwd: string): Promise<string> {
    try {
      return await this.run(cwd, ['fetch', '--all', '--prune']);
    } catch (error) {
      throw new Error(`Could not prune stale remote branches: ${messageOf(error)}`);
    } finally {
      this.invalidate(cwd);
    }
  }

  async pull(cwd: string, branch: Branch): Promise<PullResult> {
    if (branch.isRemote) {
      throw new Error('Pull Latest is available only for local branches.');
    }
    try {
      await assertNoGitOperationInProgress(cwd, `pull "${branch.name}"`);
      const current = await this.run(cwd, ['branch', '--show-current']);
      if (current === branch.name) {
        return await this.pullCurrentBranch(cwd, branch.name);
      }
      return await this.pullNonCurrentBranch(cwd, branch.name);
    } finally {
      this.invalidate(cwd);
    }
  }

  private async pullCurrentBranch(cwd: string, branchName: string): Promise<PullResult> {
    try {
      await this.run(cwd, ['rev-parse', '--verify', '@{upstream}']);
    } catch (error) {
      const remote = await this.readBranchConfig(cwd, branchName, 'remote');
      const mergeRef = await this.readBranchConfig(cwd, branchName, 'merge');
      if (!remote || !mergeRef) {
        throw new Error(`Branch "${branchName}" has no configured upstream branch.`);
      }
      throw new Error(`Upstream branch for "${branchName}" could not be resolved: ${messageOf(error)}`);
    }
    try {
      const output = await this.run(cwd, ['pull', '--ff-only']);
      return /Already up to date/i.test(output) ? 'up-to-date' : 'updated';
    } catch (error) {
      const message = messageOf(error);
      if (/Not possible to fast-forward/i.test(message)) {
        throw new Error(
          `Cannot fast-forward "${branchName}" because it has diverged from its upstream. Automatic fast-forward is not possible.`
        );
      }
      if (/no such ref was fetched|couldn't find remote ref|no such branch/i.test(message)) {
        throw new Error(`Upstream branch for "${branchName}" no longer exists on its remote.`);
      }
      throw new Error(`Pull Latest failed for "${branchName}": ${message}`);
    }
  }

  private async pullNonCurrentBranch(cwd: string, branchName: string): Promise<PullResult> {
    const localRef = `refs/heads/${branchName}`;
    let localCommit: string;
    try {
      localCommit = await this.run(cwd, ['rev-parse', '--verify', `${localRef}^{commit}`]);
    } catch (error) {
      throw new Error(`Local branch "${branchName}" does not exist: ${messageOf(error)}`);
    }

    const worktreePath = await this.findCheckedOutWorktree(cwd, branchName);
    if (worktreePath) {
      throw new Error(
        `Branch "${branchName}" is checked out in another worktree (${worktreePath}) and cannot be updated without checking it out there.`
      );
    }

    const remote = await this.readBranchConfig(cwd, branchName, 'remote');
    const mergeRef = await this.readBranchConfig(cwd, branchName, 'merge');
    if (!remote || !mergeRef) {
      throw new Error(`Branch "${branchName}" has no configured upstream branch.`);
    }

    const upstreamInfo = await this.readUpstreamRefInfo(cwd, localRef);
    const sourceRef = mergeRef.startsWith('refs/') ? mergeRef : `refs/heads/${mergeRef}`;
    const upstreamLabel = upstreamInfo.shortName ||
      (remote === '.' ? sourceRef : `${remote}/${mergeRef.replace(/^refs\/heads\//, '')}`);

    if (remote !== '.') {
      const refspec = upstreamInfo.fullRef
        ? `+${sourceRef}:${upstreamInfo.fullRef}`
        : sourceRef;
      try {
        await this.run(cwd, ['fetch', '--no-tags', remote, refspec]);
      } catch (error) {
        const message = messageOf(error);
        if (/couldn't find remote ref|no such ref/i.test(message)) {
          throw new Error(`Upstream branch "${upstreamLabel}" no longer exists on remote "${remote}".`);
        }
        throw new Error(`Failed to fetch remote "${remote}" for "${branchName}": ${message}`);
      }
    }

    const upstreamTarget = remote === '.' ? sourceRef : (upstreamInfo.fullRef || 'FETCH_HEAD');
    let upstreamCommit: string;
    try {
      upstreamCommit = await this.run(cwd, ['rev-parse', '--verify', `${upstreamTarget}^{commit}`]);
    } catch {
      throw new Error(`Upstream branch "${upstreamLabel}" could not be resolved; it may have been deleted.`);
    }

    if (localCommit === upstreamCommit) {
      await this.assertRefUnchanged(cwd, localRef, branchName, localCommit);
      return 'up-to-date';
    }

    const countsOutput = await this.run(cwd, [
      'rev-list',
      '--left-right',
      '--count',
      `${localCommit}...${upstreamCommit}`
    ]);
    const counts = parseRevListCounts(countsOutput);
    if (!counts) {
      throw new Error(`Could not compare "${branchName}" with upstream "${upstreamLabel}".`);
    }
    if (counts.ahead === 0 && counts.behind === 0) {
      await this.assertRefUnchanged(cwd, localRef, branchName, localCommit);
      return 'up-to-date';
    }
    if (counts.ahead > 0 && counts.behind === 0) {
      await this.assertRefUnchanged(cwd, localRef, branchName, localCommit);
      return 'ahead';
    }
    if (counts.ahead > 0 && counts.behind > 0) {
      throw new Error(
        `Cannot fast-forward "${branchName}" to "${upstreamLabel}" because the branches have diverged (${counts.ahead} ahead, ${counts.behind} behind). Automatic fast-forward is not possible.`
      );
    }

    const latestCurrent = await this.run(cwd, ['branch', '--show-current']);
    if (latestCurrent === branchName) {
      throw new Error(`Branch "${branchName}" became the currently checked-out branch during Pull Latest; please retry.`);
    }
    const latestWorktreePath = await this.findCheckedOutWorktree(cwd, branchName);
    if (latestWorktreePath) {
      throw new Error(
        `Branch "${branchName}" is checked out in another worktree (${latestWorktreePath}) and cannot be updated without checking it out there.`
      );
    }

    try {
      await this.run(cwd, [
        'update-ref',
        '-m',
        `pull: Fast-forward ${branchName} to ${upstreamLabel}`,
        localRef,
        upstreamCommit,
        localCommit
      ]);
    } catch (error) {
      const message = messageOf(error);
      if (/cannot lock ref|but expected|reference already exists/i.test(message)) {
        throw new Error(`Branch "${branchName}" changed concurrently during Pull Latest. Please retry.`);
      }
      throw new Error(`Could not update branch "${branchName}": ${message}`);
    }
    return 'updated';
  }

  private async assertRefUnchanged(
    cwd: string,
    localRef: string,
    branchName: string,
    expectedCommit: string
  ): Promise<void> {
    let currentCommit: string;
    try {
      currentCommit = await this.run(cwd, ['rev-parse', '--verify', `${localRef}^{commit}`]);
    } catch {
      throw new Error(`Branch "${branchName}" changed concurrently during Pull Latest. Please retry.`);
    }
    if (currentCommit !== expectedCommit) {
      throw new Error(`Branch "${branchName}" changed concurrently during Pull Latest. Please retry.`);
    }
  }

  async currentBranch(cwd: string): Promise<string> {
    const current = await this.run(cwd, ['branch', '--show-current']);
    if (!current) {
      throw new Error('HEAD is detached; this operation requires a checked-out local branch.');
    }
    return current;
  }

  private async assertNoUnmergedFiles(cwd: string): Promise<void> {
    const unmerged = await this.run(cwd, ['ls-files', '-u']);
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
      await assertNoGitOperationInProgress(cwd, `merge "${target.name}"`);
      await this.run(cwd, ['merge', '--', target.name]);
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
      await assertNoGitOperationInProgress(cwd, `rebase onto "${target.name}"`);
      await this.run(cwd, ['-c', 'rebase.autoStash=false', 'rebase', target.name]);
    } finally {
      this.invalidate(cwd);
    }
  }

  async rename(cwd: string, branch: Branch, newName: string): Promise<void> {
    if (branch.isRemote) {
      throw new Error('Remote branches cannot be renamed.');
    }
    try {
      await this.run(cwd, ['check-ref-format', '--branch', newName]);
      await this.run(cwd, ['branch', '--move', '--', branch.name, newName]);
    } finally {
      this.invalidate(cwd);
    }
  }

  async compareWithCurrent(cwd: string, target: Branch): Promise<string> {
    const current = await this.currentBranch(cwd);
    return this.run(cwd, [
      'diff',
      '--no-ext-diff',
      '--no-color',
      `${current}...${target.name}`
    ]);
  }

  async getComparisonRefs(cwd: string, target: Branch): Promise<{ current: string; base: string; target: string }> {
    const current = await this.currentBranch(cwd);
    const refs = await this.run(cwd, [
      'rev-parse',
      `refs/heads/${current}`,
      `refs/${target.isRemote ? 'remotes' : 'heads'}/${target.name}`
    ]);
    const [currentCommit, targetCommit] = refs.split(/\r?\n/);
    const base = await this.run(cwd, ['merge-base', currentCommit, targetCommit]);
    return { current, base, target: targetCommit };
  }

  async validateBranchName(cwd: string, name: string): Promise<boolean> {
    if (!name.trim()) {
      return false;
    }
    try {
      await this.run(cwd, ['check-ref-format', '--branch', name]);
      return true;
    } catch {
      return false;
    }
  }

  async create(cwd: string, name: string, startPoint?: string): Promise<void> {
    try {
      await assertNoGitOperationInProgress(cwd, `create branch "${name}"`);
      await this.run(cwd, ['check-ref-format', '--branch', name]);
      await this.run(
        cwd,
        startPoint ? ['checkout', '-b', name, startPoint] : ['checkout', '-b', name]
      );
    } finally {
      this.invalidate(cwd);
    }
  }

  async delete(cwd: string, branch: Branch, force: boolean): Promise<void> {
    if (branch.isRemote) {
      throw new Error('Remote branches cannot be deleted from this view.');
    }
    try {
      const current = await this.run(cwd, ['branch', '--show-current']);
      if (branch.isCurrent || current === branch.name) {
        throw new Error('The currently checked-out branch cannot be deleted.');
      }
      const worktreePath = await this.findCheckedOutWorktree(cwd, branch.name);
      if (worktreePath) {
        throw new Error(`Branch ${branch.name} is checked out in another worktree (${worktreePath}) and cannot be deleted.`);
      }
      try {
        await this.run(cwd, ['branch', force ? '-D' : '-d', '--', branch.name]);
      } catch (error) {
        const message = messageOf(error);
        if (!force && /not fully merged/i.test(message)) {
          throw new Error(`Branch "${branch.name}" has unmerged changes. Use Force Delete to remove it anyway.`);
        }
        throw new Error(`Could not delete branch "${branch.name}": ${message}`);
      }
    } finally {
      this.invalidate(cwd);
    }
  }
}

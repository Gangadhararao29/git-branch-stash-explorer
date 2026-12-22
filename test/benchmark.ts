import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { BranchService } from '../src/git/branchService';
import { StashService } from '../src/git/stashService';
import { createTemporaryRepository, git, removeTemporaryRepository } from './gitTestUtils';

interface OperationMetrics {
  readonly elapsedMs: number;
  readonly gitProcesses: number;
  readonly branchListMs: number;
  readonly aheadBehindMs: number;
  readonly stashListMs: number;
  readonly stashFileCountsMs: number;
  readonly heapDeltaMB: number;
}

async function measurePass(
  repos: readonly string[],
  branchService: BranchService,
  stashService: StashService,
  getCount: () => number,
  resetCount: () => void
): Promise<OperationMetrics> {
  resetCount();
  const memBefore = process.memoryUsage().heapUsed;
  const totalStart = performance.now();

  let branchListMs = 0;
  let aheadBehindMs = 0;
  let stashListMs = 0;
  let stashFileCountsMs = 0;

  for (const root of repos) {
    let t0 = performance.now();
    await branchService.list(root);
    branchListMs += performance.now() - t0;

    t0 = performance.now();
    await branchService.getAheadBehind(root);
    aheadBehindMs += performance.now() - t0;

    t0 = performance.now();
    const stashes = await stashService.list(root);
    stashListMs += performance.now() - t0;

    t0 = performance.now();
    await stashService.getFileCounts(root, stashes);
    stashFileCountsMs += performance.now() - t0;
  }

  const elapsedMs = performance.now() - totalStart;
  const memAfter = process.memoryUsage().heapUsed;

  return {
    elapsedMs: Number(elapsedMs.toFixed(1)),
    gitProcesses: getCount(),
    branchListMs: Number(branchListMs.toFixed(1)),
    aheadBehindMs: Number(aheadBehindMs.toFixed(1)),
    stashListMs: Number(stashListMs.toFixed(1)),
    stashFileCountsMs: Number(stashFileCountsMs.toFixed(1)),
    heapDeltaMB: Number(((memAfter - memBefore) / (1024 * 1024)).toFixed(2))
  };
}

async function main(): Promise<void> {
  const repos: string[] = [];
  try {
    for (let r = 0; r < 2; r++) {
      const root = createTemporaryRepository();
      repos.push(root);
      const base = git(root, ['rev-parse', 'HEAD']);
      const refLines: string[] = [];
      for (let i = 0; i < 500; i++) {
        const suffix = String(i).padStart(3, '0');
        refLines.push(`create refs/heads/bench/local-${suffix} ${base}`);
        refLines.push(`create refs/remotes/origin/bench/remote-${suffix} ${base}`);
      }
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: root,
        input: `${refLines.join('\n')}\n`,
        encoding: 'utf8'
      });

      fs.writeFileSync(path.join(root, 'tracked.txt'), `stash-work-a-${r}\n`);
      const stashA = git(root, ['stash', 'create', 'bench stash a']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), `stash-work-b-${r}\n`);
      const stashB = git(root, ['stash', 'create', 'bench stash b']);
      for (let i = 0; i < 100; i++) {
        git(root, ['stash', 'store', '-m', `bench stash ${i}`, i % 2 === 0 ? stashA : stashB]);
      }
    }

    let gitProcessCount = 0;
    class InstrumentedBranchService extends BranchService {
      protected override run(cwd: string, args: readonly string[]): Promise<string> {
        gitProcessCount++;
        return super.run(cwd, args);
      }
    }
    class InstrumentedStashService extends StashService {
      protected override run(cwd: string, args: readonly string[]): Promise<string> {
        gitProcessCount++;
        return super.run(cwd, args);
      }
    }

    const branchService = new InstrumentedBranchService();
    const stashService = new InstrumentedStashService();

    const coldCache = await measurePass(
      repos,
      branchService,
      stashService,
      () => gitProcessCount,
      () => { gitProcessCount = 0; }
    );

    const warmCache = await measurePass(
      repos,
      branchService,
      stashService,
      () => gitProcessCount,
      () => { gitProcessCount = 0; }
    );

    console.log(JSON.stringify({
      scale: {
        repositories: repos.length,
        localBranchesPerRepo: 501,
        remoteBranchesPerRepo: 500,
        stashesPerRepo: 100
      },
      coldCache,
      warmCache
    }, null, 2));
  } finally {
    for (const root of repos) {
      removeTemporaryRepository(root);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

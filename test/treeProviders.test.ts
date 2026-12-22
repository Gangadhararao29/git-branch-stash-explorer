import * as assert from "assert";
import { AheadBehind, BranchService } from "../src/git/branchService";
import { StashService } from "../src/git/stashService";
import { BranchTreeProvider } from "../src/providers/branchTreeProvider";
import { StashTreeProvider } from "../src/providers/stashTreeProvider";
import {
  BranchGroupItem,
  BranchItem,
  EmptyItem,
  RepositoryItem,
  StashItem,
} from "../src/providers/treeItems";

suite("Tree repository grouping", () => {
  test("keeps local and remote filtering through refresh and restores all branches when cleared", async () => {
    class TestBranchService extends BranchService {
      override async list() {
        return [
          { name: "main", isRemote: false, isCurrent: true },
          { name: "feature/search", isRemote: false, isCurrent: false },
          { name: "origin/main", isRemote: true, isCurrent: false },
          { name: "origin/feature/search", isRemote: true, isCurrent: false },
        ];
      }

      override async getAheadBehind() {
        return new Map<string, AheadBehind>();
      }
    }

    const provider = new BranchTreeProvider(new TestBranchService());
    try {
      provider.setRepositories(["C:\\repositories\\first"]);
      const groups = await provider.getChildren();
      provider.setFilter(" FEATURE/SEARCH ");
      provider.refresh();
      assert.deepStrictEqual(
        (await provider.getChildren(groups[0])).map((item) => item.label),
        ["feature/search"],
      );
      assert.deepStrictEqual(
        (await provider.getChildren(groups[1])).map((item) => item.label),
        ["origin/feature/search"],
      );
      provider.setFilter("no-matches");
      const noLocal = await provider.getChildren(groups[0]);
      const noRemote = await provider.getChildren(groups[1]);
      assert.strictEqual(noLocal.length, 1);
      assert.ok(noLocal[0] instanceof EmptyItem);
      assert.strictEqual(noRemote.length, 1);
      assert.ok(noRemote[0] instanceof EmptyItem);
      provider.setFilter("");
      assert.deepStrictEqual(
        (await provider.getChildren(groups[0])).map((item) => item.label),
        ["main", "feature/search"],
      );
      assert.deepStrictEqual(
        (await provider.getChildren(groups[1])).map((item) => item.label),
        ["origin/main", "origin/feature/search"],
      );
    } finally {
      provider.dispose();
    }
  });

  test("preserves stash context identity when duplicate messages shift indices", async () => {
    class TestStashService extends StashService {
      entries = [
        { ref: "stash@{0}", hash: "older", message: "same message", index: 0 },
      ];

      override async list() {
        return this.entries;
      }
    }

    const service = new TestStashService();
    const provider = new StashTreeProvider(service);
    const root = "C:\\repositories\\first";
    try {
      provider.setRepositories([root]);
      const selected = (await provider.getChildren())[0];
      assert.ok(selected instanceof StashItem);
      assert.ok(selected.id);
      service.entries = [
        { ref: "stash@{0}", hash: "newer", message: "same message", index: 0 },
        { ref: "stash@{1}", hash: "older", message: "same message", index: 1 },
      ];
      provider.refresh();
      const refreshed = await provider.getChildren();
      assert.strictEqual(refreshed[1].id, selected.id);
      assert.notStrictEqual(refreshed[0].id, selected.id);
      assert.notStrictEqual(
        new StashItem("C:\\repositories\\second", selected.stash).id,
        selected.id,
      );
    } finally {
      provider.dispose();
    }
  });

  test("keeps branch context targets while ahead/behind counts load", async () => {
    let resolveCounts!: (counts: ReadonlyMap<string, AheadBehind>) => void;
    class TestBranchService extends BranchService {
      override async list() {
        return [
          { name: "main", isRemote: false, isCurrent: true },
          {
            name: "feature/menu",
            isRemote: false,
            isCurrent: false,
            upstream: "origin/feature/menu",
          },
        ];
      }

      override getAheadBehind() {
        return new Promise<ReadonlyMap<string, AheadBehind>>((resolve) => {
          resolveCounts = resolve;
        });
      }
    }

    const provider = new BranchTreeProvider(new TestBranchService());
    const changes: unknown[] = [];
    const subscription = provider.onDidChangeTreeData((item) =>
      changes.push(item),
    );
    try {
      provider.setRepositories(["C:\\repositories\\first"]);
      const groups = await provider.getChildren();
      const branches = await provider.getChildren(groups[0]);
      changes.length = 0;
      resolveCounts(new Map([["feature/menu", { ahead: 2, behind: 1 }]]));
      await Promise.resolve();

      assert.deepStrictEqual(
        changes,
        branches,
        "Counts must update existing rows, not invalidate the tree.",
      );
      const target = branches[1];
      assert.ok(target instanceof BranchItem);
      assert.strictEqual(provider.getTreeItem(target), target);
      assert.strictEqual(branches[0].description, "current");
      assert.strictEqual(target.description, "↑2 ↓1");
      assert.strictEqual(
        target.command?.command,
        "branchStashExplorer.handleBranchClick",
      );

      const ids = branches.map((item) => item.id);
      assert.ok(ids.every(Boolean));
      provider.refresh();
      provider.setFilter("feature");
      const filtered = await provider.getChildren(groups[0]);
      assert.strictEqual(
        filtered[0].id,
        ids[1],
        "Filtering and refresh must preserve the branch handle.",
      );

      const otherRepository = await provider.getChildren(
        new BranchGroupItem("C:\\repositories\\second", false),
      );
      const remote = new BranchItem("C:\\repositories\\first", {
        name: "feature/menu",
        isRemote: true,
        isCurrent: false,
      });
      assert.notStrictEqual(otherRepository[0].id, filtered[0].id);
      assert.notStrictEqual(remote.id, filtered[0].id);
    } finally {
      subscription.dispose();
      provider.dispose();
    }
  });

  test("ignores outdated ahead/behind updates after a branch tree refresh", async () => {
    let resolveCounts!: (counts: ReadonlyMap<string, AheadBehind>) => void;
    class TestBranchService extends BranchService {
      override async list() {
        return [{ name: "main", isRemote: false, isCurrent: true }];
      }

      override getAheadBehind() {
        return new Promise<ReadonlyMap<string, AheadBehind>>((resolve) => {
          resolveCounts = resolve;
        });
      }
    }

    const provider = new BranchTreeProvider(new TestBranchService());
    const changes: unknown[] = [];
    const subscription = provider.onDidChangeTreeData((item) =>
      changes.push(item),
    );
    try {
      provider.setRepositories(["C:\\repositories\\first"]);
      const groups = await provider.getChildren();
      await provider.getChildren(groups[0]);
      provider.refresh();
      changes.length = 0;
      resolveCounts(new Map([["main", { ahead: 1, behind: 0 }]]));
      await Promise.resolve();
      assert.deepStrictEqual(changes, []);
    } finally {
      subscription.dispose();
      provider.dispose();
    }
  });

  test("updates repository grouping as repositories open and close", async () => {
    class TestStashService extends StashService {
      override async list(repositoryPath: string) {
        return [
          {
            ref: "stash@{0}",
            hash: repositoryPath,
            message: "Test stash",
            index: 0,
          },
        ];
      }
    }

    const branches = new BranchTreeProvider(new BranchService());
    const stashes = new StashTreeProvider(new TestStashService());
    const first = "C:\\repositories\\first";
    const second = "C:\\repositories\\second";

    try {
      assert.ok((await branches.getChildren())[0] instanceof EmptyItem);
      assert.ok((await stashes.getChildren())[0] instanceof EmptyItem);

      for (const roots of [[first], [first, second], [second], []]) {
        branches.setRepositories(roots);
        stashes.setRepositories(roots);

        const branchChildren = await branches.getChildren();
        const stashChildren = await stashes.getChildren();

        if (roots.length === 0) {
          assert.strictEqual(branchChildren.length, 1);
          assert.ok(branchChildren[0] instanceof EmptyItem);
          assert.strictEqual(stashChildren.length, 1);
          assert.ok(stashChildren[0] instanceof EmptyItem);
        } else if (roots.length === 1) {
          assert.strictEqual(branchChildren.length, 2);
          for (const group of branchChildren) {
            assert.ok(group instanceof BranchGroupItem);
            assert.strictEqual(group.repositoryPath, roots[0]);
          }
          assert.strictEqual(stashChildren.length, 1);
          assert.ok(stashChildren[0] instanceof StashItem);
          assert.strictEqual(stashChildren[0].repositoryPath, roots[0]);
        } else {
          assert.strictEqual(branchChildren.length, roots.length);
          assert.strictEqual(stashChildren.length, roots.length);
          for (let index = 0; index < roots.length; index++) {
            const branchRepository = branchChildren[index];
            const stashRepository = stashChildren[index];
            assert.ok(branchRepository instanceof RepositoryItem);
            assert.strictEqual(branchRepository.kind, "branchRepository");
            assert.ok(stashRepository instanceof RepositoryItem);
            assert.strictEqual(stashRepository.kind, "stashRepository");
            assert.strictEqual(branchRepository.repositoryPath, roots[index]);
            assert.strictEqual(stashRepository.repositoryPath, roots[index]);
            const groups = await branches.getChildren(branchRepository);
            assert.strictEqual(groups.length, 2);
            for (const group of groups) {
              assert.ok(group instanceof BranchGroupItem);
              assert.strictEqual(group.repositoryPath, roots[index]);
            }
            const entries = await stashes.getChildren(stashRepository);
            assert.strictEqual(entries.length, 1);
            assert.ok(entries[0] instanceof StashItem);
            assert.strictEqual(entries[0].repositoryPath, roots[index]);
          }
        }
      }
    } finally {
      branches.dispose();
      stashes.dispose();
    }
  });

  test("filters stashes by message and branch and updates changed-file count descriptions", async () => {
    let resolveCounts!: (counts: ReadonlyMap<string, number>) => void;
    class TestStashService extends StashService {
      override async list() {
        return [
          {
            ref: "stash@{0}",
            hash: "h0",
            message: "wip auth fix",
            branch: "feature/login",
            index: 0,
          },
          {
            ref: "stash@{1}",
            hash: "h1",
            message: "style tweak",
            branch: "main",
            index: 1,
          },
        ];
      }

      override getFileCounts() {
        return new Promise<ReadonlyMap<string, number>>((resolve) => {
          resolveCounts = resolve;
        });
      }
    }

    const provider = new StashTreeProvider(new TestStashService());
    const changes: unknown[] = [];
    const subscription = provider.onDidChangeTreeData((item) =>
      changes.push(item),
    );
    try {
      provider.setRepositories(["C:\\repositories\\first"]);
      const all = await provider.getChildren();
      assert.strictEqual(all.length, 2);
      changes.length = 0;
      resolveCounts(
        new Map([
          ["h0", 1],
          ["h1", 3],
        ]),
      );
      await Promise.resolve();

      assert.deepStrictEqual(changes, all);
      assert.ok(String(all[0].description).includes("1 file"));
      assert.ok(String(all[1].description).includes("3 files"));

      provider.setFilter("FEATURE/LOGIN");
      const byBranch = await provider.getChildren();
      assert.deepStrictEqual(
        byBranch.map((item) => item.label),
        ["wip auth fix"],
      );

      provider.setFilter("style");
      const byMessage = await provider.getChildren();
      assert.deepStrictEqual(
        byMessage.map((item) => item.label),
        ["style tweak"],
      );

      provider.setFilter("");
      const restored = await provider.getChildren();
      assert.strictEqual(restored.length, 2);
    } finally {
      subscription.dispose();
      provider.dispose();
    }
  });

  test("assigns expected contextValue values for tracked, untracked, current, and remote branches", () => {
    const root = "C:\\repositories\\first";
    assert.strictEqual(
      new BranchItem(root, { name: "local", isRemote: false, isCurrent: false })
        .contextValue,
      "branchLocal",
    );
    assert.strictEqual(
      new BranchItem(root, {
        name: "local-tracked",
        isRemote: false,
        isCurrent: false,
        upstream: "origin/local-tracked",
      }).contextValue,
      "branchLocalTracked",
    );
    assert.strictEqual(
      new BranchItem(root, { name: "main", isRemote: false, isCurrent: true })
        .contextValue,
      "branchCurrent",
    );
    assert.strictEqual(
      new BranchItem(root, {
        name: "main-tracked",
        isRemote: false,
        isCurrent: true,
        upstream: "origin/main-tracked",
      }).contextValue,
      "branchCurrentTracked",
    );
    assert.strictEqual(
      new BranchItem(root, {
        name: "origin/main",
        isRemote: true,
        isCurrent: false,
      }).contextValue,
      "branchRemote",
    );
  });

  test("reuses in-flight metadata requests and retries after failure without starting unexpanded repo work", async () => {
    let aheadBehindCalls = 0;
    let shouldFailAheadBehind = true;
    let resolveAheadBehind!: (counts: ReadonlyMap<string, AheadBehind>) => void;

    class TestBranchService extends BranchService {
      override async list() {
        return [
          { name: "main", isRemote: false, isCurrent: true, upstream: "origin/main" },
        ];
      }

      override getAheadBehind() {
        aheadBehindCalls++;
        if (shouldFailAheadBehind) {
          return Promise.reject(new Error("transient failure"));
        }
        return new Promise<ReadonlyMap<string, AheadBehind>>((resolve) => {
          resolveAheadBehind = resolve;
        });
      }
    }

    let fileCountCalls = 0;
    let shouldFailFileCounts = true;
    let resolveFileCounts!: (counts: ReadonlyMap<string, number>) => void;

    class TestStashService extends StashService {
      override async list() {
        return [{ ref: "stash@{0}", hash: "h0", message: "wip", index: 0 }];
      }

      override getFileCounts() {
        fileCountCalls++;
        if (shouldFailFileCounts) {
          return Promise.reject(new Error("transient stash failure"));
        }
        return new Promise<ReadonlyMap<string, number>>((resolve) => {
          resolveFileCounts = resolve;
        });
      }
    }

    const branches = new BranchTreeProvider(new TestBranchService());
    const stashes = new StashTreeProvider(new TestStashService());
    try {
      branches.setRepositories(["C:\\repositories\\first", "C:\\repositories\\second"]);
      stashes.setRepositories(["C:\\repositories\\first", "C:\\repositories\\second"]);

      // Top-level repository listing must not start metadata work for unexpanded repos.
      await branches.getChildren();
      await stashes.getChildren();
      assert.strictEqual(aheadBehindCalls, 0);
      assert.strictEqual(fileCountCalls, 0);

      const localGroup = new BranchGroupItem("C:\\repositories\\first", false);
      const firstRepo = new RepositoryItem("C:\\repositories\\first", "first", "stashRepository");

      // Failure clears pending entry so retry is possible.
      await branches.getChildren(localGroup);
      await stashes.getChildren(firstRepo);
      await Promise.resolve();
      assert.strictEqual(aheadBehindCalls, 1);
      assert.strictEqual(fileCountCalls, 1);

      shouldFailAheadBehind = false;
      shouldFailFileCounts = false;

      // Repeated getChildren while in-flight reuses the pending promise.
      const branchItems1 = await branches.getChildren(localGroup);
      const branchItems2 = await branches.getChildren(localGroup);
      const stashItems1 = await stashes.getChildren(firstRepo);
      const stashItems2 = await stashes.getChildren(firstRepo);
      assert.strictEqual(aheadBehindCalls, 2);
      assert.strictEqual(fileCountCalls, 2);

      resolveAheadBehind(new Map([["main", { ahead: 1, behind: 0 }]]));
      resolveFileCounts(new Map([["h0", 2]]));
      await Promise.resolve();
      await Promise.resolve();

      assert.strictEqual((branchItems1[0] as BranchItem).aheadBehind?.ahead, 1);
      assert.strictEqual((branchItems2[0] as BranchItem).aheadBehind?.ahead, 1);
      assert.ok(String(stashItems1[0].description).includes("2 files"));
      assert.ok(String(stashItems2[0].description).includes("2 files"));
    } finally {
      branches.dispose();
      stashes.dispose();
    }
  });
});

import * as assert from "assert";
import { BranchService } from "../src/git/branchService";
import { StashService } from "../src/git/stashService";
import { BranchTreeProvider } from "../src/providers/branchTreeProvider";
import { StashTreeProvider } from "../src/providers/stashTreeProvider";
import {
  BranchGroupItem,
  EmptyItem,
  RepositoryItem,
  StashItem,
} from "../src/providers/treeItems";

suite("Tree repository grouping", () => {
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
});

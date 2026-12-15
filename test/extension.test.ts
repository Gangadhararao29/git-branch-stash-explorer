import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getGitApi } from '../src/git/gitApi';
import { BranchService } from '../src/git/branchService';
import { StashService } from '../src/git/stashService';
import { BranchItem, StashItem } from '../src/providers/treeItems';
import { createTemporaryRepository, git } from './gitTestUtils';

suite('Extension activation', () => {
  test('registers extension commands', async () => {
    const extension = vscode.extensions.all.find(
      (candidate) => candidate.packageJSON.name === 'git-branch-stash-explorer'
    );
    assert.ok(extension);
    await extension.activate();

    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('branchStashExplorer.refreshBranches'));
    assert.ok(commands.includes('branchStashExplorer.filterBranches'));
    assert.ok(commands.includes('branchStashExplorer.fetchRepository'));
    assert.ok(commands.includes('branchStashExplorer.deleteSelectedStashes'));
    assert.ok(commands.includes('branchStashExplorer.mergeBranch'));
    assert.ok(commands.includes('branchStashExplorer.rebaseBranch'));
  });

  test('opens the selected stash in one native diff editor after its index changes', async () => {
    assert.ok(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const root = createTemporaryRepository(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    let openedTab: vscode.Tab | undefined;
    try {
      const extension = vscode.extensions.all.find(
        (candidate) => candidate.packageJSON.name === 'git-branch-stash-explorer'
      );
      assert.ok(extension);
      await extension.activate();
      const api = await getGitApi();
      assert.ok(api);
      assert.ok(await api.openRepository(vscode.Uri.file(root)));
      assert.ok((await vscode.commands.getCommands(true)).includes('git.repositories.stashView'),
        'The native selected-stash viewer command is not registered.');

      fs.writeFileSync(path.join(root, 'tracked.txt'), 'selected change\n');
      fs.writeFileSync(path.join(root, 'new.txt'), 'selected untracked change\n');
      git(root, ['stash', 'push', '-u', '-m', 'selected viewer regression']);
      const selected = (await new StashService().list(root))[0];
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'newer change\n');
      git(root, ['stash', 'push', '-m', 'newer stash']);

      const tabsBefore = new Set(vscode.window.tabGroups.all.flatMap((group) => group.tabs));
      await vscode.commands.executeCommand(
        'branchStashExplorer.viewStashChanges',
        new StashItem(root, selected)
      );
      openedTab = await new Promise<vscode.Tab>((resolve, reject) => {
        const findTab = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs)
          .find((tab) => tab.label.startsWith('Git Stash #1:') && tab.label.includes('selected viewer regression'));
        const existing = findTab();
        if (existing) { resolve(existing); return; }
        const timeout = setTimeout(() => {
          subscription.dispose();
          const labels = vscode.window.tabGroups.all.flatMap((group) => group.tabs.map((tab) => tab.label));
          reject(new Error(`The selected stash did not open in the native multi-file diff editor. Tabs: ${labels.join(', ')}`));
        }, 10000);
        const subscription = vscode.window.tabGroups.onDidChangeTabs(() => {
          const tab = findTab();
          if (!tab) { return; }
          clearTimeout(timeout);
          subscription.dispose();
          resolve(tab);
        });
      });
      const newTabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs)
        .filter((tab) => !tabsBefore.has(tab));
      assert.strictEqual(newTabs.length, 1);
      assert.ok(!(openedTab.input instanceof vscode.TabInputText));
      assert.deepStrictEqual(
        (await new StashService().list(root)).map((stash) => stash.message),
        ['newer stash', 'selected viewer regression']
      );
      assert.strictEqual(fs.readFileSync(path.join(root, 'tracked.txt'), 'utf8').trim(), 'initial');
    } finally {
      if (openedTab) { await vscode.window.tabGroups.close(openedTab); }
      await vscode.commands.executeCommand('git.close', vscode.Uri.file(root));
    }
  });

  test('opens branch comparison in one native diff editor without switching branches', async () => {
    assert.ok(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const root = createTemporaryRepository(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    let openedTab: vscode.Tab | undefined;
    try {
      const extension = vscode.extensions.all.find(
        (candidate) => candidate.packageJSON.name === 'git-branch-stash-explorer'
      );
      assert.ok(extension);
      await extension.activate();
      const api = await getGitApi();
      assert.ok(api);
      assert.ok(await api.openRepository(vscode.Uri.file(root)));

      fs.writeFileSync(path.join(root, 'old.txt'), 'renamed contents\n');
      fs.writeFileSync(path.join(root, 'deleted.txt'), 'deleted contents\n');
      git(root, ['add', 'old.txt', 'deleted.txt']);
      git(root, ['commit', '-qm', 'comparison base']);
      git(root, ['checkout', '-b', 'feature/native-compare']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'branch modification\n');
      fs.writeFileSync(path.join(root, 'added.txt'), 'branch addition\n');
      git(root, ['mv', 'old.txt', 'renamed.txt']);
      git(root, ['rm', 'deleted.txt']);
      git(root, ['add', '.']);
      git(root, ['commit', '-qm', 'comparison changes']);
      git(root, ['checkout', 'main']);
      fs.writeFileSync(path.join(root, 'current-only.txt'), 'current-only change\n');
      git(root, ['add', 'current-only.txt']);
      git(root, ['commit', '-qm', 'current-only change']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'uncommitted change\n');
      const head = git(root, ['rev-parse', 'HEAD']);
      const target = (await new BranchService().list(root)).find((branch) => branch.name === 'feature/native-compare');
      assert.ok(target);
      const tabsBefore = new Set(vscode.window.tabGroups.all.flatMap((group) => group.tabs));
      await vscode.commands.executeCommand('branchStashExplorer.compareBranch', new BranchItem(root, target));

      openedTab = await new Promise<vscode.Tab>((resolve, reject) => {
        const findTab = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs)
          .find((tab) => tab.label.startsWith('main ... feature/native-compare'));
        const existing = findTab();
        if (existing) { resolve(existing); return; }
        const timeout = setTimeout(() => {
          subscription.dispose();
          reject(new Error('Branch comparison did not open in the native multi-file diff editor.'));
        }, 10000);
        const subscription = vscode.window.tabGroups.onDidChangeTabs(() => {
          const tab = findTab();
          if (!tab) { return; }
          clearTimeout(timeout);
          subscription.dispose();
          resolve(tab);
        });
      });
      assert.strictEqual(
        vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => !tabsBefore.has(tab)).length,
        1
      );
      assert.ok(!(openedTab.input instanceof vscode.TabInputText));
      assert.ok(openedTab.label.includes('4 files'), openedTab.label);
      assert.strictEqual(git(root, ['branch', '--show-current']), 'main');
      assert.strictEqual(git(root, ['rev-parse', 'HEAD']), head);
      assert.strictEqual(fs.readFileSync(path.join(root, 'tracked.txt'), 'utf8'), 'uncommitted change\n');
    } finally {
      if (openedTab) { await vscode.window.tabGroups.close(openedTab); }
      await vscode.commands.executeCommand('git.close', vscode.Uri.file(root));
    }
  });
});

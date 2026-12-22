import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getGitApi, GitApi, GitRepository } from '../src/git/gitApi';
import { RefreshCoordinator } from '../src/core/refreshCoordinator';
import { RepositoryManager } from '../src/core/repositoryManager';
import { BranchService } from '../src/git/branchService';
import { StashService } from '../src/git/stashService';
import { BranchItem, StashItem } from '../src/providers/treeItems';
import { BranchTreeProvider } from '../src/providers/branchTreeProvider';
import { createChildCommit, createTemporaryRepository, git } from './gitTestUtils';

const selections = new Map<string, readonly unknown[]>();

interface CommandUi {
  inputs: (string | undefined)[];
  confirm: boolean;
  errors: string[];
  warnings: string[];
  information: string[];
  inputOptions: vscode.InputBoxOptions[];
}

async function withCommandUi(run: (ui: CommandUi) => Promise<void>): Promise<void> {
  const ui: CommandUi = { inputs: [], confirm: true, errors: [], warnings: [], information: [], inputOptions: [] };
  const originals = {
    input: vscode.window.showInputBox,
    warning: vscode.window.showWarningMessage,
    information: vscode.window.showInformationMessage,
    error: vscode.window.showErrorMessage
  };
  try {
    vscode.window.showInputBox = async (options) => {
      if (options) { ui.inputOptions.push(options); }
      return ui.inputs.shift();
    };
    vscode.window.showWarningMessage = async <T extends string | vscode.MessageItem>(
      message: string, ...items: (vscode.MessageOptions | T)[]
    ): Promise<T | undefined> => {
      ui.warnings.push(message);
      return ui.confirm ? items.find((item): item is T =>
        typeof item === 'string' || (typeof item === 'object' && 'title' in item)) : undefined;
    };
    vscode.window.showInformationMessage = async (message: string) => {
      ui.information.push(message);
      return undefined;
    };
    vscode.window.showErrorMessage = async (message: string) => {
      ui.errors.push(message);
      return undefined;
    };
    await run(ui);
  } finally {
    vscode.window.showInputBox = originals.input;
    vscode.window.showWarningMessage = originals.warning;
    vscode.window.showInformationMessage = originals.information;
    vscode.window.showErrorMessage = originals.error;
    selections.clear();
  }
}

suite('Extension activation', () => {
  test('registers extension commands', async () => {
    const extension = vscode.extensions.all.find(
      (candidate) => candidate.packageJSON.name === 'git-branch-stash-explorer'
    );
    assert.ok(extension);
    await extension.activate();

    const commands = await vscode.commands.getCommands(true);
    const contributed: readonly { command: string }[] = extension.packageJSON.contributes.commands;
    for (const { command } of contributed) {
      assert.ok(commands.includes(command), `Command ${command} is not registered.`);
    }
  });

  test('verifies branch actions, context targeting, bulk selection, and cancellation', async () => {
    assert.ok(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const root = createTemporaryRepository(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const remote = fs.mkdtempSync(path.join(process.env.GIT_BRANCH_STASH_TEST_ROOT, 'command-remote-'));
    const service = new BranchService();
    const item = async (name: string) => {
      const branch = (await service.list(root)).find((candidate) => candidate.name === name);
      assert.ok(branch, `Missing branch ${name}`);
      return new BranchItem(root, branch);
    };
    const execute = (command: string, target?: BranchItem) =>
      vscode.commands.executeCommand(`branchStashExplorer.${command}`, target, selections.get('branchExplorer'));
    const originalCheckout = BranchService.prototype.checkout;
    const originalRefresh = BranchTreeProvider.prototype.refresh;
    let refreshes = 0;
    const checkouts: string[] = [];
    const originalClipboard = await vscode.env.clipboard.readText();
    try {
      git(root, ['init', '--bare', '-q', remote]);
      git(root, ['remote', 'add', 'origin', remote]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);
      const api = await getGitApi();
      assert.ok(api);
      assert.ok(await api.openRepository(vscode.Uri.file(root)));
      BranchService.prototype.checkout = async function (cwd, branch) {
        checkouts.push(branch.name);
        await originalCheckout.call(this, cwd, branch);
      };
      BranchTreeProvider.prototype.refresh = function () {
        refreshes++;
        originalRefresh.call(this);
      };
      await withCommandUi(async (ui) => {
        await execute('refreshBranches');
        assert.ok(refreshes > 0);
        ui.inputs.push(undefined);
        await execute('createBranch');
        assert.strictEqual(git(root, ['branch', '--show-current']), 'main');
        ui.inputs.push('feature/created');
        await execute('createBranch');
        assert.strictEqual(git(root, ['branch', '--show-current']), 'feature/created');
        git(root, ['branch', 'keep']);
        selections.set('branchExplorer', [await item('keep')]);
        await execute('checkoutBranch', await item('main'));
        assert.deepStrictEqual(checkouts, ['main'], 'Checkout must not switch through unrelated selections.');

        const keepItem = await item('keep');
        const mainItem = await item('main');
        await vscode.commands.executeCommand('branchStashExplorer.handleBranchClick', keepItem);
        assert.strictEqual(git(root, ['branch', '--show-current']), 'main', 'Single click must not checkout.');
        await vscode.commands.executeCommand('branchStashExplorer.handleBranchClick', mainItem);
        assert.strictEqual(git(root, ['branch', '--show-current']), 'main', 'Clicking another branch must not checkout.');
        await vscode.commands.executeCommand('branchStashExplorer.handleBranchClick', keepItem);
        await vscode.commands.executeCommand('branchStashExplorer.handleBranchClick', keepItem);
        assert.strictEqual(git(root, ['branch', '--show-current']), 'keep', 'Double-clicking a branch must checkout.');
        await vscode.commands.executeCommand('branchStashExplorer.handleBranchClick', await item('keep'));
        await vscode.commands.executeCommand('branchStashExplorer.handleBranchClick', await item('keep'));
        assert.deepStrictEqual(checkouts, ['main', 'keep'], 'Double-clicking current branch must be a no-op.');
        await execute('checkoutBranch', await item('main'));
        checkouts.length = 0;

        ui.inputs.push(' CREATED ');
        await execute('filterBranches');
        ui.inputs.push(undefined);
        await execute('filterBranches');
        assert.strictEqual(ui.inputOptions[ui.inputOptions.length - 1].value, 'created');
        await execute('refreshBranches');
        await execute('clearBranchFilter');
        ui.inputs.push(undefined);
        await execute('filterBranches');
        assert.strictEqual(ui.inputOptions[ui.inputOptions.length - 1].value, '');
        ui.inputs.push(' CREATED ');
        await execute('filterBranches');
        ui.inputs.push('');
        await execute('filterBranches');
        assert.strictEqual(ui.inputOptions[ui.inputOptions.length - 1].value, 'created');
        ui.inputs.push(undefined);
        await execute('filterBranches');
        assert.strictEqual(ui.inputOptions[ui.inputOptions.length - 1].value, '');

        ui.inputs.push(undefined);
        await execute('renameBranch', await item('feature/created'));
        await item('feature/created');
        ui.inputs.push('feature/renamed');
        await execute('renameBranch', await item('feature/created'));
        await execute('copyBranchName', await item('feature/renamed'));
        assert.strictEqual(await vscode.env.clipboard.readText(), 'feature/renamed');
        ui.confirm = false;
        await execute('deleteBranch', await item('feature/renamed'));
        await item('feature/renamed');
        ui.confirm = true;
        await execute('deleteBranch', await item('feature/renamed'));
        assert.ok(!(await service.list(root)).some((branch) => branch.name === 'feature/renamed'));
        await item('keep');

        const base = git(root, ['rev-parse', 'HEAD']);
        git(root, ['branch', 'unmerged', createChildCommit(root, base, 'unmerged work')]);
        await execute('deleteBranch', await item('unmerged'));
        assert.strictEqual(ui.errors.length, 1, 'Safe deletion must report unmerged changes.');
        await item('unmerged');
        ui.errors.length = 0;
        await execute('forceDeleteBranch', await item('unmerged'));
        await item('keep');
        assert.ok(!(await service.list(root)).some((branch) => branch.name === 'unmerged'));

        git(root, ['branch', 'bulk-a']);
        git(root, ['branch', 'bulk-b']);
        selections.set('branchExplorer', [await item('bulk-a'), await item('bulk-b'), await item('main')]);
        ui.confirm = false;
        await execute('deleteSelectedBranches', await item('bulk-a'));
        await item('bulk-a');
        await item('bulk-b');
        ui.confirm = true;
        await execute('deleteSelectedBranches', await item('bulk-a'));
        assert.ok(!(await service.list(root)).some((branch) => branch.name.startsWith('bulk-')));
        await item('main');

        const child = createChildCommit(root, base, 'remote update');
        git(root, ['push', '-q', 'origin', `${child}:refs/heads/main`]);
        await execute('fetchRepository');
        assert.strictEqual(git(root, ['rev-parse', 'HEAD']), base);
        await execute('pullBranch', await item('main'));
        assert.strictEqual(git(root, ['rev-parse', 'HEAD']), child);

        git(root, ['checkout', '-b', 'rebase-target', base]);
        fs.writeFileSync(path.join(root, 'target.txt'), 'rebase target\n');
        git(root, ['add', 'target.txt']);
        git(root, ['commit', '-qm', 'rebase target']);
        const targetHash = git(root, ['rev-parse', 'HEAD']);
        git(root, ['checkout', 'main']);
        const beforeRebase = git(root, ['rev-parse', 'HEAD']);
        ui.confirm = false;
        await execute('mergeBranch', await item('rebase-target'));
        await execute('rebaseBranch', await item('rebase-target'));
        assert.strictEqual(git(root, ['rev-parse', 'HEAD']), beforeRebase);
        ui.confirm = true;
        await execute('rebaseBranch', await item('rebase-target'));
        assert.strictEqual(git(root, ['branch', '--show-current']), 'main');
        assert.strictEqual(git(root, ['merge-base', '--is-ancestor', targetHash, 'HEAD']), '');
        assert.strictEqual(ui.errors.length, 0, ui.errors.join('\n'));
      });
    } finally {
      BranchService.prototype.checkout = originalCheckout;
      BranchTreeProvider.prototype.refresh = originalRefresh;
      if (await vscode.env.clipboard.readText() === 'feature/renamed') {
        await vscode.env.clipboard.writeText(originalClipboard);
      }
      await vscode.commands.executeCommand('git.close', vscode.Uri.file(root));
    }
  });

  test('verifies stash actions, stale indices, bulk selection, and cancellation', async () => {
    assert.ok(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const root = createTemporaryRepository(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const service = new StashService();
    const stash = async (message: string) => {
      fs.writeFileSync(path.join(root, 'tracked.txt'), `${message}\n`);
      git(root, ['stash', 'push', '-m', message]);
      return new StashItem(root, (await service.list(root))[0]);
    };
    const execute = (command: string, target?: StashItem) =>
      vscode.commands.executeCommand(`branchStashExplorer.${command}`, target, selections.get('stashExplorer'));
    await withCommandUi(async (ui) => {
      await execute('refreshStashes');
      const older = await stash('older');
      const newer = await stash('newer');
      selections.set('stashExplorer', [newer]);
      await execute('applyStash', older);
      assert.strictEqual(fs.readFileSync(path.join(root, 'tracked.txt'), 'utf8').trim(), 'older');
      assert.strictEqual((await service.list(root)).length, 2, 'Apply must keep the stash.');
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'initial\n');
      await execute('popStash', older);
      assert.strictEqual(fs.readFileSync(path.join(root, 'tracked.txt'), 'utf8').trim(), 'older');
      assert.deepStrictEqual((await service.list(root)).map((entry) => entry.hash), [newer.stash.hash]);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'initial\n');

      ui.confirm = false;
      await execute('deleteStash', newer);
      assert.strictEqual((await service.list(root)).length, 1);
      ui.confirm = true;
      await execute('deleteStash', newer);
      assert.strictEqual((await service.list(root)).length, 0);

      const keep = await stash('keep');
      const second = await stash('second');
      const first = await stash('first');
      selections.set('stashExplorer', [first, second]);
      ui.confirm = false;
      await execute('deleteSelectedStashes', first);
      assert.strictEqual((await service.list(root)).length, 3);
      ui.confirm = true;
      await execute('deleteSelectedStashes', first);
      assert.deepStrictEqual((await service.list(root)).map((entry) => entry.hash), [keep.stash.hash]);
      const outside = await stash('outside');
      selections.set('stashExplorer', [keep]);
      await execute('deleteSelectedStashes', outside);
      assert.deepStrictEqual((await service.list(root)).map((entry) => entry.hash), [keep.stash.hash]);
      assert.strictEqual(ui.errors.length, 0, ui.errors.join('\n'));
    });
  });

  test('verifies bulk branch and stash deletion across repositories', async () => {
    assert.ok(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const roots = [
      createTemporaryRepository(process.env.GIT_BRANCH_STASH_TEST_ROOT),
      createTemporaryRepository(process.env.GIT_BRANCH_STASH_TEST_ROOT)
    ];
    const branchService = new BranchService();
    const stashService = new StashService();
    const branches: BranchItem[] = [];
    const stashes: StashItem[] = [];
    for (const root of roots) {
      git(root, ['branch', 'origin/shared']);
      git(root, ['update-ref', 'refs/remotes/origin/shared', 'HEAD']);
      const listed = await branchService.list(root);
      const local = listed.find((branch) => branch.name === 'origin/shared' && !branch.isRemote);
      const remote = listed.find((branch) => branch.name === 'origin/shared' && branch.isRemote);
      assert.ok(local);
      assert.ok(remote);
      branches.push(new BranchItem(root, remote), new BranchItem(root, local));
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'cross-repository stash\n');
      git(root, ['stash', 'push', '-m', 'same message']);
      stashes.push(new StashItem(root, (await stashService.list(root))[0]));
    }
    await withCommandUi(async (ui) => {
      await vscode.commands.executeCommand('branchStashExplorer.deleteSelectedBranches', branches[1], branches);
      for (const root of roots) {
        const remaining = await branchService.list(root);
        assert.ok(!remaining.some((branch) => branch.name === 'origin/shared' && !branch.isRemote));
        assert.ok(remaining.some((branch) => branch.name === 'origin/shared' && branch.isRemote));
        assert.strictEqual(git(root, ['branch', '--show-current']), 'main');
      }
      await vscode.commands.executeCommand('branchStashExplorer.deleteSelectedStashes', stashes[0], stashes);
      for (const root of roots) {
        assert.deepStrictEqual(await stashService.list(root), []);
      }
      assert.deepStrictEqual(ui.errors, []);
    });
  });

  test('fetches and merges the context branch without selecting it first', async () => {
    assert.ok(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const remote = createTemporaryRepository(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const root = fs.mkdtempSync(path.join(process.env.GIT_BRANCH_STASH_TEST_ROOT, 'context-client-'));
    await withCommandUi(async (ui) => {
      git(root, ['clone', '-q', remote, '.']);
      git(remote, ['checkout', '-b', 'feature/context-menu']);
      fs.writeFileSync(path.join(remote, 'context.txt'), 'context branch change\n');
      git(remote, ['add', 'context.txt']);
      git(remote, ['commit', '-qm', 'context branch change']);
      const target = new BranchItem(root, {
        name: 'origin/feature/context-menu', isRemote: true, isCurrent: false
      });

      const extension = vscode.extensions.all.find(
        (candidate) => candidate.packageJSON.name === 'git-branch-stash-explorer'
      );
      assert.ok(extension);
      await extension.activate();
      await vscode.commands.executeCommand('branchStashExplorer.fetchBranch', target);
      assert.strictEqual(git(root, ['rev-parse', target.branch.name]), git(remote, ['rev-parse', 'HEAD']));
      assert.deepStrictEqual(ui.information, [`Fetched remote updates for ${target.branch.name}.`]);

      await vscode.commands.executeCommand('branchStashExplorer.mergeBranch', target);
      assert.strictEqual(ui.warnings.length, 1);
      assert.ok(ui.warnings[0].includes(`Merge "${target.branch.name}" into current branch "main"`));
      assert.strictEqual(git(root, ['branch', '--show-current']), 'main');
      assert.strictEqual(git(root, ['rev-parse', 'HEAD']), git(remote, ['rev-parse', 'HEAD']));
      assert.strictEqual(fs.readFileSync(path.join(root, 'context.txt'), 'utf8').trim(), 'context branch change');
      assert.strictEqual(ui.information[1], 'Merged successfully.');
      assert.deepStrictEqual(ui.errors, []);
    });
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

  test('verifies context-menu availability, non-current pull command, bulk delete confirmation, and stash filter commands', async () => {
    assert.ok(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const extension = vscode.extensions.all.find(
      (candidate) => candidate.packageJSON.name === 'git-branch-stash-explorer'
    );
    assert.ok(extension);
    await extension.activate();

    const menus: readonly { command: string; when: string; group?: string }[] = extension.packageJSON.contributes.menus['view/item/context'];
    assert.ok(
      !menus.some((entry) => entry.when.includes('view == branchExplorer') && entry.group?.startsWith('inline')),
      'Branches must not render inline action icons on the right.'
    );
    const commandsFor = (viewItem: string) => {
      const token = new RegExp(`\\b${viewItem}\\b`);
      return menus
        .filter((entry) => entry.when.includes('view == branchExplorer') && token.test(entry.when))
        .map((entry) => entry.command);
    };

    const localTracked = commandsFor('branchLocalTracked');
    const localUntracked = commandsFor('branchLocal');
    const currentTracked = commandsFor('branchCurrentTracked');
    const currentUntracked = commandsFor('branchCurrent');
    const remote = commandsFor('branchRemote');

    assert.ok(localTracked.includes('branchStashExplorer.pullBranch'));
    assert.ok(currentTracked.includes('branchStashExplorer.pullBranch'));
    assert.ok(!localUntracked.includes('branchStashExplorer.pullBranch'));
    assert.ok(!currentUntracked.includes('branchStashExplorer.pullBranch'));
    assert.ok(!remote.includes('branchStashExplorer.pullBranch'));
    assert.ok(!remote.includes('branchStashExplorer.renameBranch'));
    assert.ok(!remote.includes('branchStashExplorer.deleteBranch'));
    assert.ok(!remote.includes('branchStashExplorer.forceDeleteBranch'));
    assert.ok(!remote.includes('branchStashExplorer.deleteSelectedBranches'));
    for (const expected of [
      'branchStashExplorer.fetchBranch',
      'branchStashExplorer.pullBranch',
      'branchStashExplorer.mergeBranch',
      'branchStashExplorer.rebaseBranch',
      'branchStashExplorer.compareBranch',
      'branchStashExplorer.renameBranch',
      'branchStashExplorer.deleteBranch',
      'branchStashExplorer.forceDeleteBranch',
      'branchStashExplorer.copyBranchName'
    ]) {
      assert.ok(localTracked.includes(expected), `Missing ${expected} on branchLocalTracked`);
    }

    const root = createTemporaryRepository(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const remoteRepo = fs.mkdtempSync(path.join(process.env.GIT_BRANCH_STASH_TEST_ROOT, 'pull-cmd-remote-'));
    const branchService = new BranchService();
    try {
      git(root, ['init', '--bare', '-q', remoteRepo]);
      git(root, ['remote', 'add', 'origin', remoteRepo]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);

      git(root, ['checkout', '-q', '-b', 'feature/non-current']);
      fs.writeFileSync(path.join(root, 'feature-file.txt'), 'feature content\n');
      git(root, ['add', 'feature-file.txt']);
      git(root, ['commit', '-qm', 'feature base']);
      const featureBase = git(root, ['rev-parse', 'HEAD']);
      git(root, ['push', '-q', '-u', 'origin', 'feature/non-current']);
      const featureUpdate = createChildCommit(root, featureBase, 'feature remote update');
      git(root, ['push', '-q', 'origin', `${featureUpdate}:refs/heads/feature/non-current`]);

      git(root, ['checkout', '-q', 'main']);
      const mainHead = git(root, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'working tree uncommitted\n');

      const api = await getGitApi();
      assert.ok(api);
      assert.ok(await api.openRepository(vscode.Uri.file(root)));

      await withCommandUi(async (ui) => {
        const nonCurrent = (await branchService.list(root)).find((b) => b.name === 'feature/non-current');
        assert.ok(nonCurrent);
        const nonCurrentItem = new BranchItem(root, nonCurrent);
        await vscode.commands.executeCommand('branchStashExplorer.pullBranch', nonCurrentItem);

        assert.strictEqual(git(root, ['rev-parse', 'refs/heads/feature/non-current']), featureUpdate);
        assert.strictEqual(git(root, ['branch', '--show-current']), 'main');
        assert.strictEqual(git(root, ['rev-parse', 'HEAD']), mainHead);
        assert.strictEqual(fs.readFileSync(path.join(root, 'tracked.txt'), 'utf8'), 'working tree uncommitted\n');
        assert.strictEqual(ui.errors.length, 0, ui.errors.join('\n'));

        const localAhead = createChildCommit(root, featureUpdate, 'local ahead');
        git(root, ['update-ref', 'refs/heads/feature/non-current', localAhead]);
        const refreshedBranch = (await branchService.list(root)).find((b) => b.name === 'feature/non-current');
        const mainBranch = (await branchService.list(root)).find((b) => b.name === 'main');
        assert.ok(refreshedBranch && mainBranch);
        const deleteItem = new BranchItem(root, refreshedBranch);
        const currentItem = new BranchItem(root, mainBranch);
        ui.confirm = false;
        await vscode.commands.executeCommand('branchStashExplorer.deleteSelectedBranches', deleteItem, [deleteItem, currentItem]);
        assert.strictEqual(ui.warnings.length, 1);
        const confirmation = ui.warnings[0];
        assert.ok(confirmation.includes(path.basename(root)), confirmation);
        assert.ok(confirmation.includes('feature/non-current'), confirmation);
        assert.ok(confirmation.includes('non-current'), confirmation);
        assert.ok(confirmation.includes('origin/feature/non-current'), confirmation);
        assert.ok(confirmation.includes('↑1 ↓0'), confirmation);

        ui.inputs.push('login');
        await vscode.commands.executeCommand('branchStashExplorer.filterStashes');
        await vscode.commands.executeCommand('branchStashExplorer.clearStashFilter');
        assert.strictEqual(ui.errors.length, 0, ui.errors.join('\n'));
      });
    } finally {
      await vscode.commands.executeCommand('git.close', vscode.Uri.file(root));
    }
  });

  test('manages repository lifecycle, linked worktrees, and pending watcher disposal cleanly', async () => {
    assert.ok(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const root = createTemporaryRepository(process.env.GIT_BRANCH_STASH_TEST_ROOT);
    const worktreeDir = fs.mkdtempSync(path.join(process.env.GIT_BRANCH_STASH_TEST_ROOT, 'rm-wt-'));
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    git(root, ['branch', 'wt-branch']);
    git(root, ['worktree', 'add', '-q', worktreeDir, 'wt-branch']);

    const onDidOpen = new vscode.EventEmitter<GitRepository>();
    const onDidClose = new vscode.EventEmitter<GitRepository>();
    const makeRepo = (repoPath: string): GitRepository => {
      const stateEmitter = new vscode.EventEmitter<void>();
      return {
        rootUri: vscode.Uri.file(repoPath),
        state: { onDidChange: stateEmitter.event },
        diffBetween: async () => []
      };
    };

    const mockApi: GitApi = {
      repositories: [],
      onDidOpenRepository: onDidOpen.event,
      onDidCloseRepository: onDidClose.event,
      getRepository: () => null,
      openRepository: async () => null,
      toGitUri: (uri) => uri
    };

    const refreshed: (readonly string[] | undefined)[] = [];
    const coordinator = new RefreshCoordinator((paths) => refreshed.push(paths), 20, 60);
    const manager = new RepositoryManager(mockApi, coordinator);
    try {
      manager.initialize();

      // Open and immediately close while async watcher initialization is pending.
      const mainRepo = makeRepo(root);
      onDidOpen.fire(mainRepo);
      const pendingContext = manager.getContext(root);
      assert.ok(pendingContext);
      onDidClose.fire(mainRepo);
      assert.strictEqual(pendingContext.isDisposed, true);
      assert.strictEqual(manager.getContext(root), undefined);

      // Open linked worktree and allow watcher setup to complete.
      const wtRepo = makeRepo(worktreeDir);
      onDidOpen.fire(wtRepo);
      const wtContext = manager.getContext(worktreeDir);
      assert.ok(wtContext);

      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.strictEqual(wtContext.isWorktree, true);
      assert.ok(wtContext.gitDir);
      assert.ok(wtContext.commonGitDir);
      assert.notStrictEqual(wtContext.gitDir?.toLowerCase(), wtContext.commonGitDir?.toLowerCase());

      onDidClose.fire(wtRepo);
      assert.strictEqual(wtContext.isDisposed, true);
      assert.deepStrictEqual(manager.getRepositoryPaths(), []);
    } finally {
      manager.dispose();
      coordinator.dispose();
      onDidOpen.dispose();
      onDidClose.dispose();
      try {
        git(root, ['worktree', 'remove', '--force', worktreeDir]);
      } catch {
        // Ignore cleanup error.
      }
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    }
  });
});

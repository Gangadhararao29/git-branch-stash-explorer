# Git Branch & Stash Explorer

A VS Code extension that adds native **Branches** and **Stashes** views to the Source Control sidebar.

## Features

- Browse alphabetically sorted local and remote branches, with current-branch, upstream, and cached ahead/behind indicators.
- Filter branch names and stashes (by message or branch), see the active filter above the list, and clear it with one click.
- Create, check out, fetch, pull latest (on current or non-current local branches), merge, rebase, compare, rename, copy, and delete branches.
- Inspect changed-file counts in stash descriptions, view stash changes, apply, pop, and delete stashes.
- Bulk-delete branches or stashes across repositories.
- Automatically refresh Git state and group repositories when more than one is open.

## Usage

Requires **VS Code 1.85+**, Git, and the built-in Git extension enabled. Open a Git repository, then expand **Branches** and **Stashes** in **Source Control**.

### Branch actions

Right-click a branch to act on it; selecting it first is not required. Single-branch actions use that branch. Bulk deletion uses the selection when the right-clicked item belongs to it; otherwise, it affects only the right-clicked item.

| Action | Behavior |
| --- | --- |
| Fetch Branch | Fetches the branch's remote, or all remotes if it has no upstream. |
| Fetch Repository | Fetches all configured remotes in the chosen repository. |
| Pull Latest | Available for any local branch with a configured upstream. Uses `git pull --ff-only` for the checked-out branch; for non-current local branches, fetches the configured remote and safely fast-forwards the branch reference without checking it out or modifying the working tree. |
| Merge into Current | Merges the selected target branch into the current branch, after confirmation. |
| Rebase Current onto This | Rebases the current branch onto the selected target branch, after confirmation. |
| Compare Branch | Shows changes since the merge base (`current...selected`), without checking out either branch or including working-tree changes. |

Click **Filter Branches** (search icon) to enter or edit a branch-name filter. The active `Filter: <text>` stays visible above the list through refreshes. **Clear Branch Filter** (X icon) or an empty search restores all branches; canceling leaves the filter unchanged.

### Stash actions

Click a stash or choose **View Stash Changes** to review its files together. Each stash description shows its ref, branch (when available), and changed-file count. Click **Filter Stashes** (search icon) to filter stashes by message or branch, and **Clear Stash Filter** (X icon) to restore all stashes. **Apply Stash** keeps the stash; **Pop Stash** removes it after successful application. Single-item and bulk deletion require confirmation.

Branch comparisons and stash changes use native multi-file diff editors when available, with inline/side-by-side layout controls. Older VS Code versions fall back to a read-only patch with a warning.

## Safety notes

- **Pull Latest** is fast-forward-only: it never switches branches, modifies the working tree when updating non-current branches, or force-resets diverged branches. It blocks updates to branches checked out in linked worktrees, detects missing/deleted upstreams, and uses compare-and-swap reference updates (`git update-ref` with the expected old commit) to guard against concurrent changes.
- Normal branch deletion protects unmerged work; force deletion requires a separate confirmation showing repository, branch name, current/upstream status, and ahead/behind counts where available.
- Current branches and branches checked out in linked worktrees cannot be deleted. Remote branches cannot be renamed or deleted.
- Merge/rebase are blocked by unresolved conflicts and never automatically abort or reset an operation.
- Stash actions resolve commit identity again when indices change. Bulk deletion proceeds in descending index order and stops if the stash list changes unexpectedly.
- Branch and stash names are passed as process arguments, never interpolated into shell commands.
- Stash creation is not included.

## Development

Install **Node.js 20.19+** and Git, run `npm install`, then press **F5** in VS Code to launch the Extension Development Host.

| Command | Purpose |
| --- | --- |
| `npm run compile` | Compile the extension and tests. |
| `npm run watch` | Recompile as files change. |
| `npm test` | Run real-Git service tests, including deletion safety and conflict handling. |
| `npm run vscode-test` | Run command, selection, confirmation/cancellation, native diff, and tree-provider tests in an Extension Host. |
| `npx @vscode/vsce package` | Compile and create a VSIX. |

Install the resulting VSIX using **Extensions: Install from VSIX...** in the Command Palette.

## Releases

Releases are published automatically to [GitHub Releases](https://github.com/Gangadhararao29/git-branch-stash-explorer/releases).
Each release includes a version-matched VSIX named `git-branch-stash-explorer-vMAJOR.MINOR.PATCH.vsix`.
The latest release and changelog are maintained by the automated release workflow after quality validation passes.

## License

[MIT](LICENSE). Extension publisher: `ChanduGangadhararao`.

# Git Branch & Stash Explorer

A lightweight VS Code extension that adds native **Branches** and **Stashes** views to the Source Control sidebar.

## Features

- Local and remote branch browsing, current-branch indication, and upstream information.
- Cached, non-blocking ahead/behind counts for local branches with available upstream refs.
- Alphabetical branch lists and a Source Control title-bar filter for branch names.
- Checkout and create local branches.
- Fetch selected remotes or all remotes for a repository, fast-forward-only pull, merge into current, rebase current onto a target, compare, and rename local branches.
- Safe local branch deletion (`git branch -d`) and separately confirmed force deletion.
- Native multi-file stash diffs when supported by the installed VS Code Git extension, with a read-only patch fallback.
- Stash apply, pop, and identity-checked deletion.
- Multi-selection and bulk deletion across repositories.
- Repository grouping when multiple repositories are open (no repository accordion for a single repository), Git API state refresh, and `.git` filesystem watchers.

Remote branches are read-only. Remote deletion and stash creation are intentionally not included.
Merge and rebase require confirmation, are blocked while the index has unresolved conflicts, and never automatically abort or reset an operation.
Click a stash or choose **View Stash Changes** to review its files together in one native multi-file diff editor. The editor's layout controls can switch between inline and side-by-side diffs. Older VS Code versions without the native stash viewer use a patch-text fallback with a warning.
**Merge Branch** merges the selected branch into the current branch. **Rebase Branch** rebases the current branch onto the selected branch. Both confirmations name the branches and operation direction.
**Compare Branch** also opens one native multi-file diff editor. It shows changes on the selected branch since its merge base with the current branch (`current...selected`), without checking out either branch or including working-tree changes. VS Code versions without the multi-file diff editor use a patch-text fallback.

## Run with F5

1. Install Node.js 20.19+ and Git.
2. Run `npm install` in this folder.
3. Open this folder in VS Code and press **F5** to launch the Extension Development Host.
4. Open **Source Control** and expand the **Branches** and **Stashes** sections.

## Build, test, and package

- `npm run compile` compiles the extension and tests.
- `npm test` runs the focused service parsing tests.
- `npm run vscode-test` runs tests in a VS Code Extension Host.
- Run `npx @vscode/vsce package` or `npm run package` to create a VSIX. Packaging compiles the extension first.

Before publishing, replace `ChanduGangadhararao` in `package.json` with the publisher ID from https://marketplace.visualstudio.com/manage, then package the extension again. The publisher ID is embedded in the VSIX.

## Safety notes

Branch and stash names are passed as process arguments (never interpolated into a shell command). The current branch and remote branches cannot be deleted. Stash deletion checks commit hashes before dropping entries and processes selected stashes in descending index order; it stops if the stash list changes unexpectedly.
Branches checked out in linked worktrees are protected from both normal and force deletion.

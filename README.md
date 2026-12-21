# AlwayGit

English | [简体中文](README.zh-CN.md)

AlwayGit brings multiple Git repositories and worktrees into one VS Code workbench. Follow the current branch through the commit graph, compare two revisions side by side, and stage individual hunks. Browse the file tree at any commit or preview image changes, including animated GIFs, without checking out another branch.

![AlwayGit Workbench showing repository and branch navigation, commit history, working-tree status, and a side-by-side file diff](docs/images/user-manual/figure-03.png)

The overview shows eight repositories, two project groups, a five-branch commit graph showing parallel development and an unmerged branch, working-tree status, and a side-by-side diff, rendered with real UI components and sample data. See the [user manual's screenshot notes](docs/USER_MANUAL.en.md#screenshot-notes) for capture details. Click the image to view it at full size.

Commit snapshots also offer visual file trees: the horizontal view shows where changes sit in the directory hierarchy, and the radial view shows the same revision's overall structure. Both figures use the manual's `AlwayGit-Demo` sample data.

![AlwayGit-Demo commit snapshot in a horizontal tree, showing only changed files and their necessary directories](docs/images/user-manual/figure-51.png)

![The same AlwayGit-Demo commit snapshot in a radial tree, showing its full directory and file structure](docs/images/user-manual/figure-52.png)

See [Full Tree in the user manual](docs/USER_MANUAL.en.md#commit-tree) for the entry points.

## Installation and launch

Use VS Code 1.106 or later and Git 2.40 or later. We recommend Git 2.46+ for [advanced operations](docs/USER_MANUAL.en.md#section-01-01).

In the Extensions view, search for `@id:alwaygit-dev.alwaygit` and select **Install**. For a manual installation, choose **Install from VSIX…** and select the [release package](https://github.com/Always1010/AlwayGit/releases) for your platform.

1. Open a trusted workspace. Run **AlwayGit: Show Workbench** from the Command Palette or select **AlwayGit → Open Workbench** in the Activity Bar.
2. Next to **Repositories**, select **Add… → Add Repository** and choose a local Git repository. Double-click it to open its history.
3. Select a commit, then a file to see its diff. To review uncommitted changes, open **Working Tree**.

Use the gear in the AlwayGit view title to choose where the workbench opens. Editor tabs, the Primary Sidebar, Secondary Sidebar, and Panel each keep independent state. See the [quick start](docs/USER_MANUAL.en.md#quick-start) for a walkthrough.

For [Remote SSH](docs/USER_MANUAL.en.md#remote-install), install the extension on the remote host. When installing from a VSIX, match the package to the host running Git. Release targets are `win32-x64`, `linux-x64`, and `linux-arm64`.

<!-- repository-only -->
### Install from a VSIX or build from source

The local build produces `artifacts/alwaygit.vsix`. For the installation menu, run `node scripts/install.mjs` on Windows or Linux, or `bash scripts/install.sh` on Linux.

To build with Node.js 24 and npm, run `npm ci` and `npm run build`, then press F5 in VS Code to launch the Extension Development Host. See [Validation and Local Updates](docs/VALIDATION.en.md#packaging-and-local-update) for packaging, installation checks, and GitHub Releases.
<!-- /repository-only -->

## Main features

- Multiple repositories and Worktrees, confirmed recursive discovery, repository removal and custom groups, and independent Workbench tabs in one window.
- Multiple-reference filters, recursive branch trees, paginated topological commit graphs, file history, combined author/date/path/code-change searches, and HEAD location.
- Commit details, complete commit trees and two-commit tree differences in independent tabs with optional change markers, Merge Parent selection, automatic two-commit and bidirectional branch comparison, file-path filtering, and read-only text/image diffs.
- Shared bottom Diff and terminal tabs with Shell selection, renaming, termination/restart, collapse, and maximization.
- Working Tree conflict, Unstaged, and Staged management; whole-file, Git-hunk, and bulk staging actions; Commit, Amend, and per-repository drafts.
- Conflict-file navigation, native three-way merge editing with a manual fallback, complete-side selection, and reviewed staged results before continuation.
- Git LFS status, tracking-rule previews, object fetching/uploading, cache checkout, and explicit historical-object downloads and previews.
- Branch, remote-branch, Tag, Stash, and Worktree management, plus Fetch, Pull, Push, Merge, ordinary and interactive Rebase, Cherry-pick, Reset, Revert, and active-operation handling.
- Reflog browsing and recovery-branch creation, plus a Worktree status overview.
- Four-region layout, resizable panels/columns, light/dark themes, Graph palettes, font size/density, English/Simplified Chinese, and session restoration.
- Offline Help & Guide with quick start, common tasks, troubleshooting, complete bilingual manuals, topic filtering, and section navigation.
- Native VS Code text editing/Diff, existing project-window reuse, and opening across windows.

For complete interactions, configuration, and feature boundaries, see the [Workbench Specification](docs/WORKBENCH_SPEC.en.md).

<!-- repository-only -->
## Documentation

| Document | Purpose |
| --- | --- |
| [User Manual (English)](docs/USER_MANUAL.en.md) / [用户手册（简体中文）](docs/USER_MANUAL.zh-CN.md) | Quick start, everyday operations, terminals, shortcuts, advanced tasks, and troubleshooting; both editions and in-application help share screenshots |
| [Workbench Specification](docs/WORKBENCH_SPEC.en.md) | Current product behavior, interactions, configuration, and feature boundaries |
| [Architecture and Development](docs/ARCHITECTURE.en.md) | Runtime structure, code entry points, conventions across layers, development workflow, and maintenance boundaries |
| [Validation and Local Updates](docs/VALIDATION.en.md) | Checks appropriate to each change, acceptance scope, validation evidence, packaging, and installation |
| [Issue Log (Chinese)](docs/ISSUES.md) | Causes, fixes, and validation records for confirmed problems |
| [Project Collaboration Rules (Chinese)](AGENTS.md) | Rules for commits, documentation, testing, and local updates |

The project has not specified an open-source license.

## Release code analysis

The card identifies its release Tag and updates only after a stable Release succeeds. See [counting rules, Pages setup, and recovery](docs/VALIDATION.en.md#release-code-analysis).

[![Release code analysis: language shares, file types and counts, and Vitest test cases](https://always1010.github.io/AlwayGit/repository-stats.en.svg)](https://always1010.github.io/AlwayGit/index.en.html)
<!-- /repository-only -->

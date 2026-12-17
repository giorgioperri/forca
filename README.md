<p align="center">
  <img src="assets/icon.png" alt="Forca logo: an orca's fin drawn as three graph lanes" width="128" height="128">
</p>

<h1 align="center">Forca</h1>

<p align="center">
  A <a href="https://git-fork.com/">Fork</a>-inspired Git client for <a href="https://onorca.dev">Orca</a>.
</p>

<p align="center">Based on <a href="https://github.com/dennib/finline">Finline</a> by Denni Bevilacqua.</p>

![Commit graph with colored lanes, ref badges, and an expanded uncommitted changes row](assets/screenshot-graph.png)

![Right-click menu on a branch badge with checkout, merge, rebase, push, rename and delete actions](assets/screenshot-sidebar.png)

## Features

- Commit graph drawn in SVG: one lane per branch, merges and forks as curves, HEAD as a hollow node.
- Ref badges: a separate GitHub icon for a local branch's matching remote, full ref names for
  remote-only branches, and a dashed border for tags.
- Follows the focused Orca workspace and refreshes by itself when HEAD, branches, tags or the
  index change, from Orca, a terminal or an agent.
- Loads 200 commits at a time as you scroll.
- Click a commit to open its details under it: hash, parents, author and committer, the full
  message, and the changed files as a folder tree with line counts.
- Fits the narrow sidebar: author and hash columns appear only when there is room.
- Git actions from a right-click on a commit, badge, or repository sidebar item (or Shift+F10 on a focused row):
  - branches and tags: check out, create, rename, delete, push, delete from the remote;
  - fast-forward a local branch to its last fetched upstream without switching branches;
  - stashes: apply, pop, create a branch, or drop;
  - integration: merge, rebase, cherry-pick, revert, and a banner to continue or abort a stopped
    one;
  - reset (soft, mixed, hard) and copying a hash or name.
- Fetch, pull and push in the header, with how far the branch is ahead and behind.
- Search the whole history (Ctrl/⌘+F or `/`): words or `"phrases"` in commit messages, branch and
  tag names, or the start of a hash, in every branch or only the current one, with Show in graph
  to jump back to a result. A switch hides remote branches.
- Forca shows command previews in action dialogs, warns before changing files that have
  uncommitted changes or that an agent is working on, and asks before anything destructive.

- Open a changed file to view its diff, side by side when there’s room.

## Install

Install from GitHub with the Orca CLI, then open the **Forca** tab in the right sidebar:

```sh
orca plugin install giorgioperri/forca
```

Orca prompts for approval. Forca has its own plugin ID (`giorgioperri.forca`) and installs separately from Finline.

Requires Orca 1.4.274 or later and `git` on your `PATH`.

## Access it asks for

Forca is a **full-access** plugin (`trusted-worker`): Orca asks you to approve it on install.

- **Runs a worker process** that calls your system `git` in the focused workspace's folder and
  watches that repository's `.git` folder for changes. It reads on its own; it changes the
  repository only when you pick an action, with fixed git arguments it validates first. On
  Windows, for a repository inside WSL, it runs that git through `wsl.exe`. It runs no other
  program for Git operations and reads none of Orca's own files.
- **`workspace:read`**: reads the focused workspace's name and branch, and the list of workspaces,
  to find which repository to show.
- **`agent:read`**: sees whether an agent is working in the workspace, to warn you before an
  action changes its files.
- **`terminal:send`**: when a fetch, pull or push needs credentials git cannot ask for in the
  background, "Run in terminal" opens a new Orca terminal with that git command.

Forca loads profile pictures from GitHub for authors identified by a GitHub `noreply` address
or a commit on a GitHub remote. If GitHub CLI (`gh`) is installed and signed in, it can also
look up authors on private remotes your account can access and match your public profile email
to local commits. Authors without a GitHub match get identicons. Forca sends no email addresses
for avatar lookups, reads no access tokens, and collects no analytics.

## Known limitations

- On older Orca hosts, Forca matches the focused workspace by name and branch. When two
  workspaces share both (for example two worktrees on `develop`), Forca asks you
  once which repository it is.
- Workspaces on remote (SSH) hosts are not supported yet: Orca doesn't tell plugins how to reach
  a workspace's host, and Forca never guesses one. The panel says so instead of showing a graph.
- On Windows, repositories inside WSL (whether Orca runs them in its WSL runtime or opens them as
  `\\wsl.localhost\…` folders) run `git` inside their distribution through `wsl.exe`, so that
  distribution needs `git`. Windows can't watch files inside WSL, so Forca checks those
  repositories for changes every 10 seconds instead of watching them.

## Development

```sh
orca plugin dev watch .                # load this folder into Orca and stream its logs
node --test src/*.test.ts              # layout and git parser tests (Node >= 22.18)
orca plugin validate .                 # the catalog's manifest checks
```

- `src/worker.ts` (worker): resolves the repository, runs `git`, watches `.git`.
- `src/layout.ts`: assigns lanes and routes edges; pure, with tests.
- `src/graph/` (html panel): draws the graph and the commit list.

To try the panel on another repository, put its path in `.orca/dev-repo.txt` (git-ignored). The
worker then shows that repository instead of the focused workspace.

Notes from the first prototype are in [docs/prototype-findings.md](docs/prototype-findings.md).

## License

[MIT](LICENSE) © 2026 Denni Bevilacqua

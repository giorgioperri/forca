// Data shapes shared by the worker and the panel.

export type RefKind = 'head' | 'branch' | 'remote' | 'tag' | 'detached' | 'stash'

export interface Ref {
  /** Display name: "main", "origin/main", "v1.0"; "HEAD" when detached. */
  name: string
  kind: RefKind
}

export interface AuthorAvatar {
  seed: number
  github?: string
}

export interface Commit {
  hash: string
  shortHash: string
  parents: string[]
  author: string
  avatar?: AuthorAvatar
  /** ms since the epoch */
  authoredAt: number
  subject: string
  refs: Ref[]
  /** In search results: the line of the body that matched, when the subject alone did not. */
  excerpt?: string
  /** Reachable only through remote refs, not a local branch, tag, or HEAD. */
  remoteOnly?: true
}

/** git's status letters: added, modified, deleted, renamed, copied, type changed, unmerged, unknown. */
export type FileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' | 'X'

export interface FileChange {
  status: FileStatus
  path: string
  /** Source path of a rename or copy. */
  from?: string
  /** Line counts; null for binary files. */
  added: number | null
  deleted: number | null
  /** Not tracked by git yet (uncommitted changes, or a stash's untracked files). */
  untracked?: boolean
  /** The commit to diff this file in, when it is not the one the list belongs to. */
  rev?: string
}

export interface FileRevision { commit: Commit; file: FileChange }
export type FileHistoryLoad = { ok: true; revisions: FileRevision[]; hasMore: boolean } | { ok: false; message: string }

export interface BlameLine {
  hash: string
  line: number
  author: string
  subject: string
  text: string
}
export type FileBlameLoad = { ok: true; lines: BlameLine[]; truncated: boolean } | { ok: false; message: string }
export type FileContentLoad = { ok: true; base64: string; name: string } | { ok: false; message: string }
export type FileLfsLoad = { ok: true; pointer: { oid: string; size: number } | null } | { ok: false; message: string }
export type DesktopResult = { ok: true; location?: 'orca' | 'external' } | { ok: false; message: string }
export type DesktopAction = { kind: 'terminal' | 'folder' } | { kind: 'reveal' | 'open' | 'openWith'; file: string } |
  { kind: 'externalDiff'; target: DiffTarget }

/** One entry of `git stash list`. */
export interface Stash {
  /** Position in the list: `stash@{index}`. It shifts when a stash is added or dropped. */
  index: number
  /** The stash's commit; it stays the same while the index shifts. */
  hash: string
  /** The commit the changes were stashed on; null when unknown. */
  base: string | null
  /** The commit that holds the stash's untracked files, when it has any. */
  untracked: string | null
  /** The message given, or "WIP on <branch>". */
  message: string
  /** The branch it was made on, as git recorded it. */
  branch: string | null
  /** ms since the epoch */
  createdAt: number
}

export interface CommitDetails {
  hash: string
  parents: string[]
  author: string
  authorEmail: string
  /** ms since the epoch */
  authoredAt: number
  committer: string
  committerEmail: string
  committedAt: number
  /** Full raw message: subject, blank line, body. */
  message: string
  /** What `files` is compared against: the first parent, or null for a root commit. */
  comparedTo: string | null
  files: FileChange[]
  /** More files changed than were sent. */
  filesTruncated: boolean
}

/** Index against HEAD, and working tree against the index (including untracked files). */
export interface WorktreeChanges {
  head: string | null
  headMessage: string
  staged: FileChangeList
  unstaged: FileChangeList
}

export interface FileChangeList { files: FileChange[]; truncated: boolean }

export type WorktreeLoad = { ok: true; changes: WorktreeChanges } | { ok: false; message: string }

export interface FileConflict {
  file: string
  token: string
  base: boolean
  ours: string | null
  theirs: string | null
  text: string | null
  markerSize: number
  embedded: boolean
}

export type ConflictLoad = { ok: true; conflict: FileConflict } | { ok: false; message: string }

export type DetailsLoad = { ok: true; details: CommitDetails } | { ok: false; message: string }

/** A multi-step operation git stopped in the middle of, usually on conflicts. */
export type Operation = 'merge' | 'rebase' | 'cherry-pick' | 'revert'

export interface RepoStatus {
  /** Current branch; null when HEAD is detached. */
  branch: string | null
  head: string | null
  /** "origin/main", or null when the branch tracks nothing. */
  upstream: string | null
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  conflicts: number
  operation: Operation | null
  remotes: string[]
}

/** A local branch, for the branch switcher. */
export interface BranchInfo {
  name: string
  /** Path of the worktree that has it checked out, this one included; null when none has. */
  worktree: string | null
}

/** Local branches and tags, newest first. */
export interface RefList {
  branches: BranchInfo[]
  tags: string[]
  /** More tags exist than were sent. */
  tagsTruncated: boolean
}

export type RefsLoad = { ok: true; refs: RefList } | { ok: false; message: string }

export interface RefTarget {
  kind: 'branch' | 'remote' | 'tag'
  name: string
  hash: string
  /** A local branch's configured remote-tracking ref, e.g. refs/remotes/origin/main. */
  upstream?: string
}

export type RefTargetsLoad = { ok: true; refs: RefTarget[]; truncated: boolean } | { ok: false; message: string }

export type StatusLoad = { ok: true; status: RepoStatus } | { ok: false; message: string }

/**
 * Everything the panel can ask git to do. The worker turns each into fixed git arguments
 * (src/actions.ts) after validating every name and hash; the panel never sends raw arguments.
 */
export type GitAction =
  | { kind: 'restoreFile'; file: string; rev: string }
  | { kind: 'resolveConflict'; file: string; token: string; choice: 'ours' | 'theirs' | 'text'; text?: string }
  | { kind: 'mergeExternal' }
  | { kind: 'stageFiles' | 'unstageFiles'; paths?: string[] }
  | { kind: 'discardFiles'; head: string | null; staged: boolean; paths: string[]; untracked: string[] }
  | { kind: 'commitChanges'; head: string | null; branch: string | null; subject: string; description: string; amend: boolean }
  // Branches and tags
  | { kind: 'checkout'; branch: string }
  | { kind: 'checkoutRemote'; remoteBranch: string; local: string }
  | { kind: 'checkoutDetached'; hash: string }
  /** HEAD at a tag's commit, detached. */
  | { kind: 'checkoutTag'; name: string }
  | { kind: 'createBranch'; name: string; at: string; checkout: boolean }
  | { kind: 'renameBranch'; from: string; to: string }
  | { kind: 'deleteBranch'; name: string; force: boolean }
  | { kind: 'createTag'; name: string; at: string; message?: string }
  | { kind: 'deleteTag'; name: string }
  // Stashes: `index` says which, `hash` lets the worker check it still is that one.
  | { kind: 'stashPush'; message?: string; includeUntracked: boolean }
  | { kind: 'stashApply'; index: number; hash: string }
  | { kind: 'stashPop'; index: number; hash: string }
  | { kind: 'stashDrop'; index: number; hash: string }
  /** A new branch at the stash's base commit, checked out, with the stash applied and dropped. */
  | { kind: 'stashBranch'; name: string; index: number; hash: string }
  // Remotes
  | { kind: 'fetch' }
  | { kind: 'pull'; mode: 'ff-only' | 'rebase' | 'merge' }
  | { kind: 'fastForwardBranch'; branch: string; upstream: string; current: boolean }
  /** The current branch to its upstream. */
  | { kind: 'push'; force: boolean }
  | { kind: 'pushBranch'; branch: string; remote: string; setUpstream: boolean; force: boolean }
  | { kind: 'renameRemoteBranch'; remote: string; from: string; to: string }
  | { kind: 'pushTag'; name: string; remote: string }
  | { kind: 'deleteRemoteBranch'; remote: string; branch: string }
  | { kind: 'deleteRemoteTag'; remote: string; name: string }
  // Integration
  | { kind: 'merge'; ref: string; noFastForward: boolean; squash: boolean }
  | { kind: 'rebase'; onto: string }
  /** `mainline` picks the first parent's side of a merge commit. */
  | { kind: 'cherryPick'; hash: string; mainline: boolean; recordOrigin: boolean }
  | { kind: 'revert'; hash: string; mainline: boolean }
  | { kind: 'continue'; operation: Operation }
  | { kind: 'abort'; operation: Operation }
  // Reset
  | { kind: 'reset'; to: string; mode: 'soft' | 'mixed' | 'hard' }

export type ActionResult =
  | { ok: true; output: string }
  | {
      ok: false
      /** auth: the remote refused or wanted a password; conflict: git stopped mid-operation. */
      reason: 'invalid' | 'auth' | 'conflict' | 'timeout' | 'failed'
      message: string
    }

export interface Candidate {
  path: string
  name: string
  branch: string | null
}

export interface RepoInfo {
  path: string
  name: string
  branch: string | null
  gitVersion: string
  /** Remote names only; URLs can carry credentials and stay in the worker. */
  githubRemotes?: string[]
}

export type GraphLoad =
  | {
      ok: true
      repo: RepoInfo
      /** Commits `skip` .. `skip + commits.length` of `git log --all --topo-order`. */
      commits: Commit[]
      /** Every stash, newest first; they are not among `commits`. */
      stashes: Stash[]
      skip: number
      hasMore: boolean
      /** How the repo path was found, for diagnostics. */
      resolvedBy: string
      watching: boolean
    }
  | {
      ok: false
      reason: 'no-workspace' | 'not-found' | 'remote' | 'git-failed'
      message: string
    }
  | {
      /** readContext has no path or id: several workspaces share its name and branch. */
      ok: false
      reason: 'ambiguous'
      message: string
      candidates: Candidate[]
    }

/** Where a search looks: every branch and tag, or only what HEAD reaches. */
export type SearchScope = 'all' | 'branch'

/** The commits a search found, newest first (a commit named by its hash first of all). */
export type SearchLoad = { ok: true; commits: Commit[]; /** More matched than were sent. */ truncated: boolean } | { ok: false; message: string }

/** One file's diff to show: `rev` is a commit hash, or 'worktree' for the uncommitted changes. */
export interface DiffTarget {
  rev: string
  file: string
  /** For the worktree revision only. Older callers may still request the combined diff. */
  layer?: 'staged' | 'unstaged'
  /** Source path of a rename or copy. */
  from?: string
}

export interface FileDiff {
  file: string
  from?: string
  /** Commit the left side comes from; null when the file did not exist there. */
  oldRev: string | null
  /** Commit the right side comes from; null for the working tree. */
  newRev: string | null
  /** `git diff` output for the file. */
  patch: string
  /** Only the changed regions were sent, with 3 lines of context: the whole file was too big. */
  partial: boolean
  /** The patch was cut at the size cap. */
  truncated: boolean
}

export type DiffLoad = { ok: true; diff: FileDiff } | { ok: false; message: string }

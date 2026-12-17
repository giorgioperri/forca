// Forca's worker: finds the focused workspace's repository (local or in WSL),
// reads it with git, runs the git actions the panel asks for, and watches/polls the repo so open panels refresh.
import { watch, type FSWatcher } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { AUTH_FAILURE, buildArgs, CONFLICT, isRefName, isRemoteAction, stashTarget } from './actions'
import {
  currentBranch,
  git,
  gitDirs,
  gitVersion,
  readBranchUpstream,
  readCommitDetails,
  readCommitAuthorEmail,
  readCommits,
  readFileDiff,
  readFileHistory,
  readFileBlame,
  readFileVersion,
  readLfsPointer,
  fileObject,
  readGitHubRepositories,
  publishedAuthorCommit,
  readRefList,
  readRefTargets,
  readRemoteRenameTip,
  readStashes,
  readStatus,
  readUntrackedOfStash,
  readWorktreeChanges,
  readWorktreeLayers,
  remoteNames,
  runGit,
  searchCommits,
  stashAt
} from './git'
import { searchTerms } from './search.ts'
import { inspectConflict, writeConflictResolution } from './merge-conflicts.ts'
import { hasConflictMarkers } from './conflict-text.ts'
import { openDesktopFile, openExternalDiff, openGhostty } from './desktop.ts'
import { fetchGitHubAvatar, fetchOwnAuthorAvatar, fetchPublishedAuthorAvatar, isPublicGitHubRepository } from './github-avatars.ts'
import { changedPaths, isRev, isSafeRelPath, WORKTREE_REV } from './target.ts'
import { wslFingerprint, wslLookupError, wslTarget, type WslTarget } from './wsl.ts'
import type { ActionResult, Candidate, ConflictLoad, DesktopAction, DesktopResult, DetailsLoad, DiffLoad, DiffTarget, FileBlameLoad, FileContentLoad, FileHistoryLoad, FileLfsLoad, GitAction, GraphLoad, RefsLoad, RefTargetsLoad, SearchLoad, StatusLoad, WorktreeLoad } from './types'

async function buildAction(path: string, action: GitAction, remotes: string[], signal?: AbortSignal) {
  const built = buildArgs(action, { remotes })
  if (!built.ok || action.kind !== 'renameRemoteBranch') return built
  try {
    const remoteRenameTip = await readRemoteRenameTip(path, action, signal)
    return buildArgs(action, { remotes, remoteRenameTip })
  } catch (error) {
    return { ok: false as const, message: (error as Error).message }
  }
}

const DEFAULT_LIMIT = 200
// About 250 bytes of JSON per commit keeps a full page well under the 1 MiB answer cap.
const MAX_LIMIT = 1000
const DEBOUNCE_MS = 300
// Edits in the working tree come in bursts (a save, a build, an install): wait for a pause,
// but never longer than this, so a busy tree still refreshes.
const WORKTREE_DEBOUNCE_MS = 500
const WORKTREE_MAX_WAIT_MS = 3000
// About 100 bytes of JSON per file; a huge commit lists the first ones and says it was cut.
const MAX_FILES = 2000
// The branch switcher filters by name; past this many tags it says the list was cut.
const MAX_TAGS = 500
const MAX_STASHES = 100
const MAX_FOUND = 500
const HASH = /^[0-9a-f]{4,64}$/i
const safeDesktopPath = (file: unknown): file is string => typeof file === 'string' && isSafeRelPath(file) &&
  !file.includes('\\') && file.split('/').every((part) => part !== '' && part !== '.' && part.toLowerCase() !== '.git')
// Paths under the git dir whose change means the graph may have changed.
// Stopped merges, rebases and cherry-picks leave marker files there too.
const RELEVANT =
  /^(packed-refs|refs[\\/].*|logs[\\/]refs[\\/]stash|(worktrees[\\/][^\\/]+[\\/])?(HEAD|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|index|rebase-merge|rebase-apply))$/
// Orca writes these on every agent turn (checkpoints); the graph leaves them out, so they never refresh it.
const ORCA_REFS = /^refs[\\/]orca[\\/]/
// Remote actions wait on the network; local ones should be quick but a big rebase is not.
const REMOTE_TIMEOUT_MS = 120_000
const LOCAL_TIMEOUT_MS = 60_000
// fs.watch can't watch the WSL share (it throws EISDIR), so repositories there are polled
// instead. Each poll starts wsl.exe and runs git status, so keep it infrequent.
const WSL_POLL_MS = 10_000

type Resolved =
  | { ok: true; path: string; resolvedBy: string; workspaceId?: string }
  | Exclude<GraphLoad, { ok: true } | { reason: 'git-failed' }>

const isLocal = (hostId: string | null) => hostId === null || hostId === 'local'
const samePath = (a: string, b: string) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()

/**
 * Development aid: a repo path in `<plugin>/.orca/dev-repo.txt` overrides the focused workspace,
 * so the graph can be tried on a fixture repo. `.orca/` is git-ignored and never shipped.
 */
async function devOverride(): Promise<string | null> {
  try {
    const file = fileURLToPath(new URL('../.orca/dev-repo.txt', import.meta.url))
    const path = (await readFile(file, 'utf8')).trim()
    return path.length > 0 ? path : null
  } catch {
    return null
  }
}

// Workspace id of each resolved path, so git.terminal can open a terminal for workspaces
// workspace.list leaves out (WSL runtime).
const workspaceIdByPath = new Map<string, string>()

async function resolveRepo(orca: OrcaWorkerApi, preferredPath?: string): Promise<Resolved> {
  const override = await devOverride()
  if (override) {
    return { ok: true, path: override, resolvedBy: 'dev override (.orca/dev-repo.txt)' }
  }

  const context = await orca.host.call('workspace.readContext', {})
  if (!context) return { ok: false, reason: 'no-workspace', message: 'No workspace is focused.' }

  const { workspaces } = await orca.host.call('workspace.list', {})
  // Newer hosts name the focused workspace with an id. For a worktree it is `<projectId>::<path>`,
  // while workspace.list may give the same row an identity-based id, so compare both forms.
  const id = context.workspaceId
  const byId = id ? workspaces.filter((w) => w.id === id || `${w.projectId}::${w.path}` === id) : []
  const found = (w: { path: string; id: string }, resolvedBy: string): Resolved => {
    workspaceIdByPath.set(w.path, w.id)
    return { ok: true, path: w.path, resolvedBy, workspaceId: w.id }
  }
  // A pick from the panel wins over the focused workspace, but only for a path Orca lists as a
  // local workspace: the panel can point the graph at another workspace, never at any folder.
  const pinned = preferredPath ? workspaces.find((w) => isLocal(w.hostId) && samePath(w.path, preferredPath)) : undefined
  // Picking the focused workspace itself is not a pick: it keeps following.
  if (pinned && !byId.includes(pinned)) return found(pinned, 'pinned')
  if (byId.length > 0 && isLocal(byId[0].hostId)) return found(byId[0], 'workspace id')
  // Without an id, match by name and branch.
  const matches =
    byId.length > 0
      ? byId
      : workspaces.filter((w) => w.name === context.displayName && (w.branch ?? null) === (context.branch || null))

  const local = matches.filter((w) => isLocal(w.hostId))
  if (local.length === 1) return found(local[0], 'name+branch (local)')

  if (local.length > 1) {
    const candidates: Candidate[] = local.map((w) => ({ path: w.path, name: basename(w.path), branch: w.branch }))
    return {
      ok: false,
      reason: 'ambiguous',
      message: `${local.length} workspaces are named "${context.displayName}" on ${context.branch}.`,
      candidates
    }
  }

  // Workspaces on another host (SSH, a paired machine): plugins can't yet learn how to reach the
  // host, and Forca never guesses one, so git never runs there.
  if (matches.some((w) => !isLocal(w.hostId))) {
    return {
      ok: false,
      reason: 'not-found',
      message: `"${context.displayName}" is on a remote host. Forca doesn't support remote workspaces yet.`
    }
  }

  // Workspaces of Orca's WSL runtime can be missing from workspace.list; the id still names
  // the path, which is usable when it exists inside a WSL distribution.
  const idPath = id?.includes('::') ? id.slice(id.indexOf('::') + 2) : null
  if (idPath && (await wslTarget(idPath))) {
    if (id) workspaceIdByPath.set(idPath, id)
    return { ok: true, path: idPath, resolvedBy: 'workspace id (WSL path)', workspaceId: id }
  }

  orca.log(
    `no workspace matches ${JSON.stringify(context)}; listed: ${JSON.stringify(
      workspaces.map((w) => ({ id: w.id, name: w.name, branch: w.branch, hostId: w.hostId, path: w.path, projectId: w.projectId }))
    )}`
  )
  return {
    ok: false,
    reason: 'not-found',
    message: [
      `No workspace "${context.displayName}" on ${context.branch || 'no branch'} (id ${id ?? 'none'}).`,
      idPath ? wslLookupError() : null
    ]
      .filter(Boolean)
      .join('\n')
  }
}

let watcher: FSWatcher | null = null
let worktreeWatcher: FSWatcher | null = null
let poller: ReturnType<typeof setInterval> | null = null
// The main worktree holds the git dir; its changes are the other watcher's business.
const IN_GIT_DIR = /^\.git([\\/]|$)/

export default function activate(orca: OrcaWorkerApi): void {
  let watchedPath: string | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  // Repos graph.load has resolved: commit.details runs git only in one of these.
  const served = new Set<string>()
  async function workspaceFor(path: string): Promise<string | undefined> {
    const { workspaces } = await orca.host.call('workspace.list', {})
    const local = workspaces.find((workspace: { path: string; hostId: string | null }) => isLocal(workspace.hostId) && samePath(workspace.path, path))
    return local?.id ?? workspaceIdByPath.get(path)
  }
  const githubRepos = new Map<string, Awaited<ReturnType<typeof readGitHubRepositories>>>()

  orca.panels.handle('author.avatar', async (request: { account: string } | { path: string; hash: string }, { signal }) => {
    if ('account' in request) return { image: await fetchGitHubAvatar(request.account, signal) }
    const { path, hash } = request
    if (!served.has(path) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(hash)) return { image: null }
    const email = await readCommitAuthorEmail(path, hash, signal).catch(() => '')
    if (!email) return { image: null }
    const remotes = githubRepos.get(path) ?? []
    for (const { name, repository } of remotes) {
      if (signal.aborted) return { image: null }
      const published = await publishedAuthorCommit(path, email, name, signal).catch(() => null)
      if (!published) continue
      const isPublic = await isPublicGitHubRepository(repository)
      const image = await fetchPublishedAuthorAvatar(repository, published, isPublic, signal)
      if (image) return { image }
    }
    return { image: await fetchOwnAuthorAvatar(email, signal) }
  })

  async function watchRepo(path: string): Promise<boolean> {
    // A failed local watch leaves watcher null, so the next load retries it.
    if (watchedPath === path && (watcher || poller)) return true
    stopWatching()
    watchedPath = path

    try {
      const target = await wslTarget(path)
      if (target) {
        pollRepo(path, target)
        return true
      }
      const { commonDir } = await gitDirs(path)
      // The common dir holds refs and, under worktrees/<name>, each worktree's HEAD and index.
      watcher = watch(commonDir, { recursive: true }, (_event, file) => {
        if (file && (!RELEVANT.test(String(file)) || ORCA_REFS.test(String(file)) || String(file).endsWith('.lock'))) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          orca.log(`repo changed (${String(file)}), notifying panels`)
          orca.panels.post('repo.changed', { path })
        }, DEBOUNCE_MS)
      })
      watcher.on('error', (error) => orca.log(`watch error: ${error.message}`))
      orca.log(`watching ${commonDir}`)
      watchWorktree(path)
      return true
    } catch (error) {
      watchedPath = null
      orca.log(`watch failed: ${(error as Error).message}`)
      return false
    }
  }

  /** Posts `repo.changed` and `worktree.changed` when a polled fingerprint of the repo changes. */
  function pollRepo(path: string, target: WslTarget): void {
    let last: { refs: string; worktree: string } | null = null
    let busy = false
    const tick = async () => {
      if (busy) return
      busy = true
      try {
        const next = await wslFingerprint(target)
        if (last && next.refs !== last.refs) orca.panels.post('repo.changed', { path })
        if (last && next.worktree !== last.worktree) orca.panels.post('worktree.changed', { path })
        last = next
      } catch (error) {
        orca.log(`poll failed: ${(error as Error).message}`)
      } finally {
        busy = false
      }
    }
    poller = setInterval(tick, WSL_POLL_MS)
    void tick()
    orca.log(`polling ${target.path} in WSL (${target.distro}) every ${WSL_POLL_MS} ms`)
  }

  let worktreeTimer: ReturnType<typeof setTimeout> | null = null
  let worktreeSince = 0

  /** Posts `worktree.changed` when files change, so the uncommitted-changes row stays current. */
  function watchWorktree(path: string): void {
    worktreeWatcher?.close()
    worktreeWatcher = null
    try {
      worktreeWatcher = watch(path, { recursive: true }, (_event, file) => {
        if (file && IN_GIT_DIR.test(String(file))) return
        const now = Date.now()
        if (!worktreeTimer) worktreeSince = now
        else clearTimeout(worktreeTimer)
        const wait = Math.max(0, Math.min(WORKTREE_DEBOUNCE_MS, worktreeSince + WORKTREE_MAX_WAIT_MS - now))
        worktreeTimer = setTimeout(() => {
          worktreeTimer = null
          orca.panels.post('worktree.changed', { path })
        }, wait)
      })
      worktreeWatcher.on('error', (error) => orca.log(`worktree watch error: ${error.message}`))
    } catch (error) {
      orca.log(`worktree watch failed: ${(error as Error).message}`)
    }
  }

  orca.panels.handle('graph.load', async ({ limit, skip, preferredPath, remotes: showRemotes }, { signal }): Promise<GraphLoad> => {
    const resolved = await resolveRepo(orca, preferredPath)
    if (!resolved.ok) return resolved
    const max = Math.min(Math.max(1, limit ?? DEFAULT_LIMIT), MAX_LIMIT)
    const from = Math.max(0, skip ?? 0)
    try {
      const remotes = await remoteNames(resolved.path)
      const [version, branch, stashes, github, page] = await Promise.all([
        gitVersion(resolved.path),
        currentBranch(resolved.path),
        readStashes(resolved.path, MAX_STASHES, signal),
        from === 0 ? readGitHubRepositories(resolved.path, remotes, signal) : undefined,
        // One extra tells us whether another page exists.
        readCommits(resolved.path, { skip: from, limit: max + 1, remotes, showRemotes: showRemotes !== false }, signal)
      ])
      const watching = await watchRepo(resolved.path)
      served.add(resolved.path)
      if (github) githubRepos.set(resolved.path, github)
      const githubRemotes = github?.map(({ name }) => name)
      return {
        ok: true,
        repo: { path: resolved.path, name: basename(resolved.path), branch, gitVersion: version, ...(githubRemotes ? { githubRemotes } : {}) },
        commits: page.slice(0, max),
        stashes,
        skip: from,
        hasMore: page.length > max,
        resolvedBy: resolved.resolvedBy,
        watching
      }
    } catch (error) {
      return { ok: false, reason: 'git-failed', message: (error as Error).message }
    }
  })

  orca.panels.handle('repo.list', async (): Promise<{ repos: Candidate[] }> => {
    const { workspaces } = await orca.host.call('workspace.list', {})
    const seen = new Set<string>()
    const repos: Candidate[] = []
    for (const w of workspaces) {
      const key = w.path.replace(/\\/g, '/').toLowerCase()
      if (!isLocal(w.hostId) || seen.has(key)) continue
      seen.add(key)
      repos.push({ path: w.path, name: basename(w.path), branch: w.branch ?? null })
    }
    return { repos: repos.sort((a, b) => a.name.localeCompare(b.name)) }
  })

  orca.panels.handle('graph.search', async ({ path, query, remotes: showRemotes, scope }, { signal }): Promise<SearchLoad> => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    if (typeof query !== 'string') return { ok: false, message: 'Not a search.' }
    try {
      const remotes = await remoteNames(path)
      return { ok: true, ...(await searchCommits(path, searchTerms(query), { limit: MAX_FOUND, remotes, showRemotes: showRemotes !== false, scope: scope === 'branch' ? 'branch' : 'all' }, signal)) }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('repo.status', async ({ path }, { signal }): Promise<StatusLoad> => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    try {
      return { ok: true, status: await readStatus(path, signal) }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('refs.list', async ({ path }, { signal }): Promise<RefsLoad> => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    try {
      return { ok: true, refs: await readRefList(path, MAX_TAGS, signal) }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('refs.targets', async ({ path }, { signal }): Promise<RefTargetsLoad> => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    try {
      return { ok: true, ...await readRefTargets(path, signal) }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('branch.upstream', ({ path, branch }, { signal }) =>
    served.has(path) && typeof branch === 'string' && isRefName(branch) ? readBranchUpstream(path, branch, signal) : null)

  // One action at a time per repository: git takes its own locks, but two at once from the
  // panel would only race each other.
  const running = new Set<string>()

  orca.panels.handle('git.run', async ({ path, action }: { path: string; action: GitAction }, { signal }): Promise<ActionResult> => {
    if (!served.has(path)) return { ok: false, reason: 'invalid', message: 'Unknown repository; reload the graph.' }
    if (running.has(path)) return { ok: false, reason: 'invalid', message: 'Another git action is still running.' }
    if (action.kind === 'mergeExternal') return { ok: false, reason: 'invalid', message: 'Open the merge tool in a terminal.' }
    running.add(path)
    try {
      const remotes = await remoteNames(path)
      let built = await buildAction(path, action, remotes, signal)
      let wroteConflictText = false
      if (!built.ok) return { ok: false, reason: 'invalid', message: built.message }
      if (action.kind === 'restoreFile') {
        if (!safeDesktopPath(action.file)) return { ok: false, reason: 'invalid', message: 'Invalid file path.' }
        const { hash } = await fileObject(path, action.rev, action.file, signal, false)
        built = buildArgs({ ...action, rev: hash }, { remotes })
        if (!built.ok) return { ok: false, reason: 'invalid', message: built.message }
      }
      if (action.kind === 'resolveConflict') {
        const snapshot = await inspectConflict(path, action.file, signal)
        if (snapshot.conflict.token !== action.token || !snapshot.conflict.embedded) {
          return { ok: false, reason: 'invalid', message: 'The conflict changed or requires an external merge tool. Review it again.' }
        }
        if (action.choice === 'text') {
          if (snapshot.conflict.text === null || hasConflictMarkers(action.text!, snapshot.conflict.markerSize)) {
            return { ok: false, reason: 'invalid', message: 'Resolve all conflict markers before staging the file.' }
          }
          await writeConflictResolution(snapshot.path, snapshot.mode, action.text!)
          wroteConflictText = true
        } else if (!snapshot.conflict[action.choice]) {
          built = buildArgs(action, { remotes, conflictSideMissing: true })
          if (!built.ok) return { ok: false, reason: 'invalid', message: built.message }
        }
      }
      if (action.kind === 'commitChanges' || action.kind === 'discardFiles') {
        const status = await readStatus(path, signal)
        if (status.head !== action.head || (action.kind === 'commitChanges' && status.branch !== action.branch)) {
          return { ok: false, reason: 'invalid', message: 'The checkout changed. Review the changes and try again.' }
        }
        if (status.operation || status.conflicts) {
          return { ok: false, reason: 'invalid', message: 'Resolve conflicts or finish the current Git operation first.' }
        }
      }
      if (action.kind === 'discardFiles' || ((action.kind === 'stageFiles' || action.kind === 'unstageFiles') && action.paths)) {
        const layers = await readWorktreeLayers(path, signal)
        const staged = new Set(changedPaths(layers.staged))
        const unstaged = new Set(changedPaths(layers.unstaged))
        const untracked = new Set(layers.untracked)
        const stale = 'The selected files changed. Review the updated file lists and try again.'
        if (action.kind === 'discardFiles') {
          if (!action.paths.every((file) => (action.staged ? staged : unstaged).has(file)) ||
            !action.untracked.every((file) => untracked.has(file))) {
            return { ok: false, reason: 'invalid', message: stale }
          }
          if (action.staged && action.paths.some((file) => unstaged.has(file) || untracked.has(file))) {
            return { ok: false, reason: 'invalid', message: 'A selected file also has unstaged edits. Unstage it or discard its unstaged edits first.' }
          }
        } else if (!action.paths!.every((file) => action.kind === 'unstageFiles' ? staged.has(file) : unstaged.has(file) || untracked.has(file))) {
          return { ok: false, reason: 'invalid', message: stale }
        }
      }
      if (action.kind === 'fastForwardBranch') {
        const ref = `refs/heads/${action.branch}`
        const tracked = await git(path, ['for-each-ref', '--format=%(refname)%00%(upstream)', '--', ref], signal)
        if (tracked.trimEnd() !== `${ref}\0${action.upstream}`) {
          return { ok: false, reason: 'invalid', message: 'The branch or its upstream changed. Refresh the graph and try again.' }
        }
        if (action.current) {
          const status = await readStatus(path, signal)
          if (status.branch !== action.branch || status.operation || status.conflicts) {
            return { ok: false, reason: 'invalid', message: 'The checkout changed or a Git operation is in progress. Finish it and try again.' }
          }
        }
      }
      // Stash indexes shift when a stash is added or dropped elsewhere: act only on the one meant.
      const target = stashTarget(action)
      if (target && !(await stashAt(path, target.index, signal))?.startsWith(target.hash.toLowerCase())) {
        return { ok: false, reason: 'invalid', message: 'The stashes changed since the list was read. Try again.' }
      }
      const remote = isRemoteAction(action)
      orca.log(action.kind === 'commitChanges' ? 'git commit' : `git ${built.args.join(' ')}`)
      const options = { timeoutMs: remote ? REMOTE_TIMEOUT_MS : LOCAL_TIMEOUT_MS, signal }
      let result = await runGit(path, built.args, options)
      if (wroteConflictText && result.code !== 0) result.stderr = `The merged text was saved, but Git could not stage it.\n${result.stderr}`
      if (result.code === 0 && built.after) {
        result = await runGit(path, built.after, { timeoutMs: LOCAL_TIMEOUT_MS, signal })
        if (result.code !== 0) {
          const partial = action.kind === 'renameRemoteBranch'
            ? 'The remote branch was renamed, but Git could not update the local upstream.'
            : action.kind === 'resolveConflict'
              ? 'The working file was updated but could not be staged.'
              : 'Tracked edits were discarded; untracked cleanup failed.'
          result.stderr = `${partial}\n${result.stderr}`
        }
      }
      const output = [result.stdout, result.stderr].map((s) => s.trim()).filter(Boolean).join('\n')
      if (result.code === 0) return { ok: true, output }
      if (result.timedOut) {
        return { ok: false, reason: 'timeout', message: `git ${built.args[0]} took too long and was stopped.\n${output}` }
      }
      if (remote && AUTH_FAILURE.test(output)) return { ok: false, reason: 'auth', message: output }
      if (CONFLICT.test(output)) return { ok: false, reason: 'conflict', message: output }
      return { ok: false, reason: 'failed', message: output || `git ${built.args[0]} failed (exit ${result.code}).` }
    } catch (error) {
      return { ok: false, reason: 'failed', message: (error as Error).message }
    } finally {
      running.delete(path)
    }
  })

  orca.panels.handle('git.terminal', async ({ path, action }) => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    if (!isRemoteAction(action) && action.kind !== 'mergeExternal') return { ok: false, message: 'This action cannot run in a terminal.' }
    const built = await buildAction(path, action, await remoteNames(path))
    if (!built.ok) return { ok: false, message: built.message }
    // resolveRepo remembers the id of workspaces workspace.list leaves out (WSL runtime, remote).
    const workspaceId = await workspaceFor(path)
    if (!workspaceId) return { ok: false, message: 'No Orca workspace has this repository open.' }
    // Every argument passed buildArgs' checks (names from a safe character set), so plain
    // quoting is enough for any shell the terminal runs.
    const quote = (arg: string) => (/^[\w.\/@:+=-]+$/.test(arg) ? arg : `"${arg}"`)
    const format = (args: string[]) => ['git', ...args].map(quote).join(' ')
    const command = built.after ? `${format(built.args)} && ${format(built.after)}` : format(built.args)
    await orca.host.call('terminal.create', { workspaceId, title: `Forca: git ${built.args[0]}`, command })
    return { ok: true }
  })

  orca.panels.handle('repo.desktop', async ({ path, action }: { path: string; action: DesktopAction }, { signal }): Promise<DesktopResult> => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    try {
      switch (action.kind) {
        case 'terminal': {
          const workspaceId = await workspaceFor(path)
          if (workspaceId) {
            await orca.host.call('terminal.create', { workspaceId, title: `Forca: ${basename(path)}` })
            return { ok: true, location: 'orca' }
          }
          await openGhostty(path, signal)
          return { ok: true, location: 'external' }
        }
        case 'folder':
          await openDesktopFile(path, 'folder', undefined, signal)
          return { ok: true }
        case 'open':
        case 'openWith':
        case 'reveal':
          if (!safeDesktopPath(action.file)) return { ok: false, message: 'Invalid file path.' }
          await openDesktopFile(path, action.kind, action.file, signal)
          return { ok: true }
        case 'externalDiff': {
          const { file, from, rev, layer } = action.target
          if (!safeDesktopPath(file) || (from !== undefined && !safeDesktopPath(from)) ||
            typeof rev !== 'string' || !isRev(rev) ||
            (layer !== undefined && (rev !== WORKTREE_REV || (layer !== 'staged' && layer !== 'unstaged')))) {
            return { ok: false, message: 'Invalid diff target.' }
          }
          await openExternalDiff(path, action.target, signal)
          return { ok: true }
        }
        default: return { ok: false, message: 'Unknown desktop action.' }
      }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  function historicalTarget(path: string, rev: string, file: string): boolean {
    return served.has(path) && typeof rev === 'string' && HASH.test(rev) && safeDesktopPath(file)
  }

  orca.panels.handle('file.history', async ({ path, rev, file, limit }, { signal }): Promise<FileHistoryLoad> => {
    if (!historicalTarget(path, rev, file)) return { ok: false, message: 'Invalid file history target.' }
    try {
      const page = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(1000, Math.floor(limit))) : 100
      return { ok: true, ...await readFileHistory(path, rev, file, page, signal) }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('file.blame', async ({ path, rev, file }, { signal }): Promise<FileBlameLoad> => {
    if (!historicalTarget(path, rev, file)) return { ok: false, message: 'Invalid blame target.' }
    try {
      return { ok: true, ...await readFileBlame(path, rev, file, signal) }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('file.content', async ({ path, rev, file }, { signal }): Promise<FileContentLoad> => {
    if (!historicalTarget(path, rev, file)) return { ok: false, message: 'Invalid file revision.' }
    try {
      const bytes = await readFileVersion(path, rev, file, 680 * 1024, signal)
      return { ok: true, base64: bytes.toString('base64'), name: file.split('/').at(-1)! }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('file.lfs', async ({ path, rev, file }, { signal }): Promise<FileLfsLoad> => {
    if (!historicalTarget(path, rev, file)) return { ok: false, message: 'Invalid file revision.' }
    try {
      return { ok: true, pointer: await readLfsPointer(path, rev, file, signal) }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('file.conflict', async ({ path, file }, { signal }): Promise<ConflictLoad> => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    if (typeof file !== 'string' || !isSafeRelPath(file) || file.includes('\\') || file.split('/').some((part) => !part || part === '.')) {
      return { ok: false, message: 'Invalid conflicted file path.' }
    }
    try {
      return { ok: true, conflict: (await inspectConflict(path, file, signal)).conflict }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('worktree.changes', async ({ path }, { signal }): Promise<WorktreeLoad> => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    try {
      return { ok: true, changes: await readWorktreeChanges(path, MAX_FILES, signal) }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('file.diff', async ({ path, rev, file, from, layer }, { signal }): Promise<DiffLoad> => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    // The fields end up in git arguments and file paths: a hash or the worktree, and paths that
    // stay inside the repository. readFileDiff then turns a hash into a commit's (resolveCommit).
    if (typeof rev !== 'string' || !isRev(rev)) return { ok: false, message: `Not a commit hash: ${rev}` }
    if (typeof file !== 'string' || !isSafeRelPath(file)) return { ok: false, message: `Not a file of the repository: ${file}` }
    if (from !== undefined && (typeof from !== 'string' || !isSafeRelPath(from))) return { ok: false, message: `Not a file of the repository: ${from}` }
    if (layer !== undefined && (rev !== WORKTREE_REV || (layer !== 'staged' && layer !== 'unstaged'))) return { ok: false, message: 'Invalid diff layer.' }
    const target: DiffTarget = { rev, file, from, layer }
    try {
      return { ok: true, diff: await readFileDiff(path, target, signal) }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  orca.panels.handle('commit.details', async ({ path, hash, untracked }, { signal }): Promise<DetailsLoad> => {
    if (!served.has(path)) return { ok: false, message: 'Unknown repository; reload the graph.' }
    if (!HASH.test(hash)) return { ok: false, message: `Not a commit hash: ${hash}` }
    if (untracked !== undefined && !HASH.test(untracked)) return { ok: false, message: `Not a commit hash: ${untracked}` }
    try {
      const details = await readCommitDetails(path, hash, MAX_FILES, signal)
      if (untracked) {
        const files = details.files.concat(await readUntrackedOfStash(path, untracked, signal))
        details.files = files.slice(0, MAX_FILES)
        details.filesTruncated ||= files.length > MAX_FILES
      }
      return { ok: true, details }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })
}

function stopWatching(): void {
  watcher?.close()
  watcher = null
  worktreeWatcher?.close()
  worktreeWatcher = null
  if (poller) clearInterval(poller)
  poller = null
}

export function deactivate(): void {
  stopWatching()
}

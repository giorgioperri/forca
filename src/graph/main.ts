// Forca graph panel: an isolated HTML frame that draws the commit graph in SVG beside the
// commit list. It talks to the worker with orca.plugin.request and refreshes when the worker
// posts `repo.changed` or Orca reports `workspace.changed`. Git actions live in actions.ts.
import { edgePath, layoutGraph, rightmostLanes, type Layout } from '../layout.ts'
import { hasAllTerms, hashPrefix, searchTerms, splitMarks } from '../search.ts'
import { WORKTREE_REV } from '../target.ts'
import type {
  Candidate,
  Commit,
  CommitDetails,
  DetailsLoad,
  FileChange,
  GraphLoad,
  Ref,
  RefTarget,
  RefTargetsLoad,
  RepoInfo,
  RepoStatus,
  SearchLoad,
  SearchScope,
  Stash,
  StatusLoad,
  WorktreeChanges,
  WorktreeLoad
} from '../types.ts'
import { checkoutRow, checkoutSidebarBranch, commitMenu, createToolbar, initActions, initBranchSwitcher, refMenu, renderBanner, stashMenu, worktreeMenu } from './actions.ts'
import { createDiffView, type DiffView } from './diffview.ts'
import { bindFileMenu } from './file-menu.ts'
import { currentBranchIcon, el, githubIcon, icon, ICONS, moving, svg } from './dom.ts'
import { orca } from './frame.ts'
import { initInspectorResize } from './inspector-resize.ts'
import { closeMenu, openMenu, toast, tooltip, type MenuEntry, type MenuOptions } from './overlay.ts'
import { createWorktreeView } from './worktree.ts'
import { createColumnResize, initHistoryColumnResize } from './column-resize.ts'
import { renderAuthorAvatar, resetHistoryAvatars } from './author-avatar.ts'

const PAGE = 200
/** The most commits the worker sends for one request (its MAX_LIMIT). */
const MAX_PAGE = 1000
const ROW_H = 22
const PAD_X = 5
const LABEL_OFFSET = 10 // measured from the center of the rightmost occupied lane
const NODE_R = 2.5
const LANE_COLORS = 8
const historyDate = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
const inspectorDate = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
})
const dockDetails = matchMedia('(min-width: 600px) and (min-height: 440px)')
const wideNav = matchMedia('(min-width: 760px)')
const PINS_KEY = 'finline.pins'
const MAX_PINS = 200

const $ = <T extends Element>(id: string) => document.getElementById(id) as unknown as T
const repoEl = $<HTMLElement>('repo')
const branchEl = $<HTMLButtonElement>('branch')
const branchNameEl = $<HTMLElement>('branch-name')
const refreshEl = $<HTMLButtonElement>('refresh')
const searchEl = $<HTMLButtonElement>('search')
const optionsEl = $<HTMLButtonElement>('options')
const searchBoxEl = $<HTMLElement>('search-box')
const searchInputEl = $<HTMLInputElement>('search-input')
const searchCountEl = $<HTMLElement>('search-count')
const searchScopeEl = $<HTMLButtonElement>('search-scope')
const searchClearEl = $<HTMLButtonElement>('search-clear')
const messageEl = $<HTMLElement>('message')
const historyEl = $<HTMLElement>('history')
const columnsEl = $<HTMLElement>('columns')
const listEl = $<HTMLElement>('list')
const graphEl = $<SVGSVGElement>('graph')
const rowsEl = $<HTMLElement>('rows')
const moreEl = $<HTMLElement>('more')
const detailsEl = $<HTMLElement>('details')
const inspectorSplitter = $<HTMLElement>('inspector-splitter')
const bannerEl = $<HTMLElement>('banner')
const refNavEl = $<HTMLElement>('ref-nav')
const repoViewEl = refNavEl.parentElement!
const repoResizer = createColumnResize(repoViewEl, refNavEl, {
  key: 'forca.repoSidebarWidth', label: 'Resize repository sidebar', min: 152, max: 420, fraction: 0.42
})
refNavEl.after(repoResizer.divider)
const refFilterEl = $<HTMLInputElement>('ref-filter')
const refNoteEl = $<HTMLElement>('ref-note')
const allCommitsEl = $<HTMLButtonElement>('all-commits')
const localChangesEl = $<HTMLButtonElement>('local-changes')
const stashRefsEl = $<HTMLElement>('stash-refs')
const refGroups = {
  branch: $<HTMLElement>('local-refs'),
  remote: $<HTMLElement>('remote-refs'),
  tag: $<HTMLElement>('tag-refs')
}
const headerCheck = currentBranchIcon()
branchEl.prepend(headerCheck)
const syncInspectorSize = initInspectorResize(historyEl, columnsEl, inspectorSplitter, detailsEl)
initHistoryColumnResize(historyEl, columnsEl, listEl)

let repo: RepoInfo | null = null
/** Commits loaded so far, in `git log` order; paging counts these. */
let commits: Commit[] = []
/** Every stash of the repo; each gets a row above the commit it was made on. */
let stashes: Stash[] = []
/** What the list shows: commits and stashes, or the current search results. */
let rows: Commit[] = []
let hasMore = false
let selected: string | null = null
let selectionInitialized = false
let seq = 0
let loading = false
/** The page being fetched, so callers that need it loaded can wait for it. */
let pendingMore: Promise<void> | null = null

// ---- Pinning: which repo a workspace is, when name + branch match several ---------------------
// readContext has no workspace id, but terminal ids are unique, so the pin is keyed by them.

function readPins(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(PINS_KEY) ?? '{}') ?? {}
  } catch {
    return {}
  }
}

function writePins(pins: Record<string, string>): void {
  const keys = Object.keys(pins)
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_PINS))) delete pins[key]
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify(pins))
  } catch {
    // Storage unavailable: the person picks again next time.
  }
}

async function terminalIds(): Promise<string[]> {
  try {
    const context = await orca.host.call('workspace.readContext', {})
    return context ? context.terminals.map((t: { id: string }) => t.id) : []
  } catch {
    return []
  }
}

let sessionPick: string | null = null

async function pinnedPath(): Promise<string | null> {
  const pins = readPins()
  for (const id of await terminalIds()) if (pins[id]) return pins[id]
  return sessionPick
}

async function pin(path: string): Promise<void> {
  const pins = readPins()
  for (const id of await terminalIds()) pins[id] = path
  writePins(pins)
}

/** True when the shown repo came from a pick, so it can be picked again. */
let pickedRepo = false

/** Forgets this workspace's pick: the graph follows the focused workspace again, or the picker returns if it is ambiguous. */
async function unpin(): Promise<void> {
  const pins = readPins()
  for (const id of await terminalIds()) delete pins[id]
  writePins(pins)
  sessionPick = null
  await refresh()
}

// ---- Loading -------------------------------------------------------------------------------

async function request(page: { limit: number; skip: number }): Promise<GraphLoad> {
  const preferred = await pinnedPath()
  const input = { ...page, remotes: showRemotes }
  // The host refuses keys whose value is undefined, so add preferredPath only when set.
  return orca.plugin.request('graph.load', preferred ? { ...input, preferredPath: preferred } : input)
}

// ---- View options ----------------------------------------------------------------------------

const REMOTES_KEY = 'finline.showRemotes'

function readShowRemotes(): boolean {
  try {
    return localStorage.getItem(REMOTES_KEY) !== 'false'
  } catch {
    return true
  }
}

/** Off: remote branches lose their badges, and commits only they reach leave the graph. */
let showRemotes = readShowRemotes()

function setShowRemotes(on: boolean): void {
  showRemotes = on
  try {
    localStorage.setItem(REMOTES_KEY, String(on))
  } catch {
    // Storage is off: the choice lasts until the panel reloads.
  }
  optionsEl.classList.toggle('active', !on)
  renderRefNav()
  // Fewer commits may be reachable now: start over from the first page.
  commits = []
  void refresh()
}

// ---- Search ----------------------------------------------------------------------------------
// The worker searches the whole history (subjects, bodies, branch and tag names); while a search
// is on, the list shows what it found instead of the graph, with the words highlighted.

interface Search {
  query: string
  terms: string[]
  results: Commit[]
  truncated: boolean
  /** The answer for this query has not come yet; `results` are the previous query's. */
  pending: boolean
  error: string | null
}

let search: Search | null = null
/** 'branch' searches only what HEAD reaches. Kept while the panel is open. */
let searchScope: SearchScope = 'all'
let searchSeq = 0
let searchTimer: ReturnType<typeof setTimeout> | null = null
const SEARCH_DEBOUNCE_MS = 200

function setQuery(query: string): void {
  if (searchTimer) clearTimeout(searchTimer)
  searchSeq++ // an answer still on its way is for the words before these
  const terms = searchTerms(query)
  if (terms.length === 0) {
    const was = search
    search = null
    renderSearchState()
    if (was) {
      select(null)
      renderList()
      queueMicrotask(maybeLoadMore)
    }
    return
  }
  if (selected === WORKTREE) select(null)
  search = { query, terms, results: search?.results ?? [], truncated: false, pending: true, error: null }
  renderSearchState()
  renderList()
  searchTimer = setTimeout(() => void runSearch(), SEARCH_DEBOUNCE_MS)
}

async function runSearch(): Promise<void> {
  const mine = ++searchSeq
  const path = repo?.path
  if (!search || !path) return
  const { query } = search
  let result: SearchLoad
  try {
    result = await orca.plugin.request('graph.search', { path, query, remotes: showRemotes, scope: searchScope })
  } catch (error) {
    const e = error as { code?: string; message?: string }
    result = { ok: false, message: `${e.code ?? 'error'}: ${e.message ?? String(error)}` }
  }
  if (mine !== searchSeq || !search || repo?.path !== path) return
  search = result.ok
    ? { ...search, results: result.commits, truncated: result.truncated, pending: false, error: null }
    : { ...search, results: [], truncated: false, pending: false, error: result.message }
  renderSearchState()
  renderList()
}

/** Stashes whose message has every word, then the commits the worker found. */
function searchRows(found: Search): Commit[] {
  const mine = stashes.filter((stash) => hasAllTerms(`${stash.message} stash@{${stash.index}}`, found.terms))
  return [...mine.map((stash) => stashCommit(stash, false)), ...found.results]
}

function renderSearchState(): void {
  renderNavModes()
  searchEl.classList.toggle('active', search !== null)
  searchClearEl.hidden = searchInputEl.value === ''
  if (!search) searchCountEl.textContent = ''
  else if (search.pending) searchCountEl.textContent = '…'
  else if (search.error) searchCountEl.textContent = 'failed'
  else {
    const count = searchRows(search).length
    searchCountEl.textContent = `${count}${search.truncated ? '+' : ''} ${count === 1 ? 'commit' : 'commits'}`
  }
}

function setSearchScope(scope: SearchScope): void {
  searchScope = scope
  searchScopeEl.classList.toggle('active', scope === 'branch')
  searchScopeEl.setAttribute('aria-pressed', String(scope === 'branch'))
  if (search) {
    search = { ...search, pending: true }
    renderSearchState()
    renderList()
    void runSearch()
  }
}

let jumpSeq = 0
/** Ends the search and shows `hash` in the graph, loading pages until it is there. */
async function showInGraph(hash: string): Promise<void> {
  const mine = ++jumpSeq
  const path = repo?.path
  const current = () => mine === jumpSeq && path === repo?.path && !search
  diffView.close()
  searchInputEl.value = ''
  setQuery('')
  closeSearch()
  if (selected === WORKTREE) select(null)
  const shown = () => rows.some((c) => c.hash === hash)
  let stalls = 0
  while (current() && !shown()) {
    // A refresh (the repo changed) reloads what is loaded: wait for it, then go on paging.
    if (loading) {
      await new Promise((done) => setTimeout(done, 100))
      continue
    }
    if (!hasMore) break
    const before = commits.length
    await loadMore()
    if (commits.length === before && ++stalls > 3) break // the pages keep failing
  }
  if (!current()) return
  listEl.focus()
  if (shown()) reveal(hash, true)
  else toast({ tone: 'warning', title: 'Not in the graph', detail: 'No branch or tag reaches this commit any more.' })
}

function openSearch(): void {
  // The results show in the list, which an open diff covers.
  diffView.close()
  searchBoxEl.hidden = false
  searchEl.setAttribute('aria-expanded', 'true')
  searchInputEl.focus()
  searchInputEl.select()
}

/** Closing the bar keeps the search: the lens stays lit until the field is cleared. */
function closeSearch(): void {
  if (searchBoxEl.hidden) return
  searchBoxEl.hidden = true
  searchEl.setAttribute('aria-expanded', 'false')
}

// ---- Repository navigation ------------------------------------------------------------------

let navTargets: RefTargetsLoad | null = null
let navSeq = 0
let navBranch: string | null = null
const navFolderOpen = new Map<string, boolean>()
type RefKind = keyof typeof refGroups
const refKinds: RefKind[] = ['branch', 'remote', 'tag']
const refSection = (kind: RefKind) => refGroups[kind].closest('details')!
const stashSection = stashRefsEl.closest('details')!
const navSections = [...refKinds.map(refSection), stashSection]
let sectionsBeforeFilter: boolean[] | null = null

async function loadRefNav(): Promise<void> {
  refNavEl.hidden = !repo
  if (!repo || !wideNav.matches) return
  const { path } = repo
  const mine = ++navSeq
  renderNavModes()
  if (!navTargets) renderRefNav()
  let result: RefTargetsLoad
  try {
    result = await orca.plugin.request('refs.targets', { path })
  } catch {
    result = { ok: false, message: 'Could not load refs' }
  }
  if (mine !== navSeq || path !== repo?.path) return
  if (navBranch !== repo.branch || JSON.stringify(navTargets) !== JSON.stringify(result)) {
    navTargets = result
    renderRefNav()
  }
}

function renderRefNav(): void {
  // A refresh can replace the row or move its ref while the menu is open.
  if (refNavEl.querySelector('.ref-link[aria-expanded="true"]')) closeMenu()
  navBranch = repo?.branch ?? null
  const query = refFilterEl.value.trim().toLowerCase()
  const targets = navTargets?.ok ? navTargets.refs : []
  const matches = targets.filter((ref) => (showRemotes || ref.kind !== 'remote') && ref.name.toLowerCase().includes(query))
  const matchingStashes = stashes.filter((stash) => `stash@{${stash.index}} ${stash.message}`.toLowerCase().includes(query))
  if (query) sectionsBeforeFilter ??= navSections.map((section) => section.open)
  else if (sectionsBeforeFilter) {
    for (const [i, section] of navSections.entries()) section.open = sectionsBeforeFilter[i]
    sectionsBeforeFilter = null
  }
  for (const kind of refKinds) {
    const refs = matches.filter((ref) => ref.kind === kind)
    const entries = kind === 'tag'
      ? refs.map((ref) => renderRefLink(ref, ref.name))
      : renderRefFolders(buildTree(refs, (ref) => ref.name), kind, '', Boolean(query))
    refGroups[kind].replaceChildren(...entries)
    const section = refSection(kind)
    section.hidden = entries.length === 0
    if (query && !section.hidden) section.open = true
  }
  stashRefsEl.replaceChildren(...matchingStashes.map(renderStashLink))
  stashSection.hidden = matchingStashes.length === 0
  if (query && !stashSection.hidden) stashSection.open = true
  const note = !navTargets ? 'Loading refs…'
    : !navTargets.ok ? navTargets.message
    : matches.length === 0 && matchingStashes.length === 0 ? (query ? 'No matches' : 'No refs')
    : navTargets.truncated ? 'More refs are available in history search' : ''
  refNoteEl.textContent = note
  refNoteEl.hidden = !note
}

function bindNavMenu(
  button: HTMLButtonElement,
  open: (at: { x: number; y: number }, options: MenuOptions) => void
): void {
  button.setAttribute('aria-haspopup', 'menu')
  button.setAttribute('aria-expanded', 'false')
  const show = (at: { x: number; y: number }) => {
    if (!status) return
    open(at, {
      returnFocus: button,
      onClose: () => button.setAttribute('aria-expanded', 'false')
    })
    button.setAttribute('aria-expanded', 'true')
  }
  button.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    show({ x: event.clientX, y: event.clientY })
  })
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
    event.preventDefault()
    const box = button.getBoundingClientRect()
    show({ x: box.left, y: box.bottom })
  })
}

function renderRefLink(ref: RefTarget, label: string): HTMLButtonElement {
  const isCurrent = ref.kind === 'branch' && ref.name === navBranch
  const button = el('button', isCurrent ? 'ref-link current' : 'ref-link')
  button.type = 'button'
  button.title = isCurrent ? `${ref.name} (checked out)` : ref.name
  button.setAttribute('aria-label', button.title)
  const glyph = isCurrent
    ? currentBranchIcon()
    : ref.kind === 'remote' && isGitHubRef(ref.name) ? githubIcon() : icon(ICONS[ref.kind])
  button.append(glyph, el('span', '', label))
  button.addEventListener('click', (event) => {
    if (event.detail <= 1) void showInGraph(ref.hash)
  })
  if (ref.kind !== 'tag') {
    button.addEventListener('dblclick', (event) => {
      event.preventDefault()
      const branches = navTargets?.ok ? navTargets.refs.filter((item) => item.kind === 'branch') : []
      void checkoutSidebarBranch(ref, branches, { x: event.clientX, y: event.clientY }, { returnFocus: button })
    })
  }
  bindNavMenu(button, (at, options) => {
    // Include same-name remote branches even when the sidebar filter hides them.
    const refs = navTargets?.ok ? navTargets.refs : []
    const twins = ref.kind === 'branch'
      ? (status?.remotes ?? []).filter((remote) => refs.some((target) => target.kind === 'remote' && target.name === `${remote}/${ref.name}`))
      : []
    refMenu(ref, twins, ref.hash, at, options)
  })
  return button
}

function renderStashLink(stash: Stash): HTMLButtonElement {
  const name = `stash@{${stash.index}}`
  const button = el('button', 'ref-link')
  button.type = 'button'
  button.title = `${name} · ${stash.message}`
  button.setAttribute('aria-label', button.title)
  button.append(icon(ICONS.stash), el('span', '', stash.message || name))
  button.addEventListener('click', () => void showInGraph(stash.hash))
  bindNavMenu(button, (at, options) => stashMenu(stash, at, options))
  return button
}

function renderRefFolders(folder: Folder<RefTarget>, kind: 'branch' | 'remote', parent: string, filtering: boolean): HTMLElement[] {
  const entries: HTMLElement[] = []
  for (const child of [...folder.folders.values()].sort((a, b) => byName(a.name, b.name))) {
    const prefix = parent ? `${parent}/${child.name}` : child.name
    const key = `${kind}:${prefix}`
    const details = el('details', 'ref-folder')
    const summary = el('summary', '')
    summary.title = prefix
    const label = el('span', 'ref-folder-label')
    label.append(treeIcon('folder'), el('span', 'ref-folder-name', child.name))
    summary.append(label)
    const contents = el('div', 'ref-folder-children')
    contents.append(...renderRefFolders(child, kind, prefix, filtering))
    const containsHead = kind === 'branch' && navBranch?.startsWith(`${prefix}/`)
    const defaultOpen = Boolean(containsHead || (kind === 'remote' && !parent))
    let wasOpen = filtering || (navFolderOpen.get(key) ?? defaultOpen)
    details.open = wasOpen
    details.addEventListener('toggle', () => {
      if (!filtering && details.isConnected && details.open !== wasOpen) {
        wasOpen = details.open
        navFolderOpen.set(key, wasOpen)
      }
    })
    details.append(summary, contents)
    entries.push(details)
  }
  const leaves = folder.entries.map((ref) => ({ ref, label: baseName(ref.name) }))
  leaves.sort((a, b) => byName(a.label, b.label))
  entries.push(...leaves.map(({ ref, label }) => renderRefLink(ref, label)))
  return entries
}

function renderNavModes(): void {
  const count = localChangesCount()
  localChangesEl.textContent = count ? `Local Changes (${count})` : 'Local Changes'
  localChangesEl.setAttribute('aria-pressed', String(selected === WORKTREE))
  allCommitsEl.setAttribute('aria-pressed', String(selected !== WORKTREE && !search))
}

function headCommit(): Commit | undefined {
  return commits.find((commit) => commit.refs.some((ref) => ref.kind === 'head' || ref.kind === 'detached')) ?? commits[0]
}

function selectDefaultCommit(): void {
  if (selectionInitialized || !dockDetails.matches || search) return
  const head = headCommit()
  if (head) select(head.hash)
}

/** Appends text to a node with the searched words marked. */
function fill<T extends HTMLElement>(node: T, text: string): T {
  if (!search) {
    node.textContent = text
    return node
  }
  for (const part of splitMarks(text, search.terms)) node.append(part.hit ? el('mark', '', part.text) : part.text)
  return node
}

/**
 * Reloads from the top, keeping as many commits as are already shown. Past MAX_PAGE it takes
 * several requests, and draws once at the end, so a commit far down stays selected.
 */
async function refresh(): Promise<void> {
  const mine = ++seq
  const wanted = Math.max(PAGE, commits.length)
  setLoading(true)
  try {
    let result = await request({ skip: 0, limit: Math.min(wanted, MAX_PAGE) })
    while (mine === seq && result.ok && result.hasMore && result.commits.length < wanted) {
      const loaded = result.commits.length
      const more = await request({ skip: loaded, limit: Math.min(wanted - loaded, MAX_PAGE) })
      if (!more.ok || more.repo.path !== result.repo.path) break
      result = { ...result, commits: result.commits.concat(more.commits), hasMore: more.hasMore }
    }
    if (mine !== seq) return
    await apply(result, false)
  } catch (error) {
    if (mine === seq) showError(error)
  } finally {
    if (mine === seq) setLoading(false)
  }
}

function loadMore(): Promise<void> {
  if (!hasMore || loading) return Promise.resolve()
  pendingMore ??= fetchMore().finally(() => {
    pendingMore = null
    moreEl.hidden = !hasMore || search !== null
  })
  return pendingMore
}

async function fetchMore(): Promise<void> {
  const mine = seq
  moreEl.hidden = false
  try {
    const result = await request({ skip: commits.length, limit: PAGE })
    if (mine !== seq) return
    await apply(result, true)
  } catch (error) {
    if (mine === seq) showError(error)
  }
}

async function apply(result: GraphLoad, append: boolean): Promise<void> {
  pickedRepo = result.ok && result.resolvedBy.startsWith('pinned')
  if (!result.ok) {
    if (repo) closeMenu()
    repo = null
    refNavEl.hidden = true
    navTargets = null
    selectionInitialized = false
    commits = []
    stashes = []
    hasMore = false
    detailsCache.clear()
    diffView.close()
    select(null)
    worktreeView?.dispose()
    worktreeView = null
    renderList()
    setStatus(null)
    if (result.reason === 'ambiguous') showPicker(result.message, result.candidates)
    else showMessage(result.reason === 'no-workspace' ? 'No workspace' : 'No repository', result.message)
    return
  }
  if (result.resolvedBy.startsWith('pinned')) await pin(result.repo.path) // new terminals inherit it
  const switched = repo?.path !== result.repo.path
  const previousHosts = repo?.githubRemotes
  const previousStashes = stashes
  const shown = new Set(switched ? [] : commits.map((c) => c.hash))
  repo = append && !switched ? { ...result.repo, githubRemotes: previousHosts } : result.repo
  commits = append ? commits.concat(result.commits) : result.commits
  stashes = result.stashes ?? []
  hasMore = result.hasMore
  if (switched) {
    closeMenu()
    status = null // the other repo's: no uncommitted-changes row until this one's status arrives
    detailsCache.clear()
    diffView.close()
    select(null)
    worktreeView?.dispose()
    worktreeView = null
    selectionInitialized = false
    changesFilter = ''
    refFilterEl.value = ''
    navFolderOpen.clear()
    navTargets = null
    listEl.scrollTop = 0
  }
  hideMessage()
  renderHeader()
  renderList()
  if (!append) {
    if (navTargets && (previousHosts?.join('\n') !== repo.githubRemotes?.join('\n') ||
      JSON.stringify(previousStashes) !== JSON.stringify(stashes))) renderRefNav()
    selectDefaultCommit()
    void loadRefNav()
    animateArrivals(shown)
    void loadStatus()
    if (search) void runSearch() // the history moved under the search
  }
  // A short page may not fill the list; keep loading until it scrolls.
  queueMicrotask(maybeLoadMore)
}

// ---- Status: branch, upstream, uncommitted changes, a stopped merge --------------------------

let status: RepoStatus | null = null
let statusSeq = 0
const toolbar = createToolbar()
refreshEl.closest('header')?.after(toolbar.node)
// A file's diff takes the history's place; the list keeps its scroll for when it comes back.
let listScroll = 0
const diffView = createDiffView({
  onToggle: (open) => {
    if (open) listScroll = listEl.scrollTop
    historyEl.hidden = open
    if (!open) {
      listEl.scrollTop = listScroll
      drawGraph()
      const focus = selected === WORKTREE ? localChangesEl : listEl
      focus.focus({ preventScroll: true })
    }
  }
})
historyEl.after(diffView.node)
// The repository name in the header is a button: it points the graph at another workspace's repository.
const switchRepoEl = $<HTMLButtonElement>('switch-repo')

const sameRepoPath = (a: string, b: string) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()

/** The menu of local workspaces; a pick stays until "Follow the focused workspace". */
async function openRepoMenu(): Promise<void> {
  let repos: Candidate[]
  try {
    repos = (await orca.plugin.request('repo.list', {})).repos
  } catch (error) {
    showError(error)
    return
  }
  const box = switchRepoEl.getBoundingClientRect()
  const entries: MenuEntry[] = [{ heading: repos.length ? 'Show the repository of' : 'No local workspaces' }]
  for (const candidate of repos) {
    const current = repo !== null && sameRepoPath(candidate.path, repo.path)
    entries.push({
      label: candidate.name,
      hint: current ? 'shown' : (candidate.branch ?? undefined),
      disabled: current,
      run: async () => {
        sessionPick = candidate.path
        await pin(candidate.path)
        void refresh()
      }
    })
  }
  entries.push('separator', {
    label: 'Follow the focused workspace',
    disabled: pickedRepo ? false : 'Already following it',
    run: () => void unpin()
  })
  openMenu(entries, { x: box.left, y: box.bottom + 4 }, { returnFocus: switchRepoEl })
}

function setStatus(next: RepoStatus | null): void {
  status = next
  toolbar.render(status)
  renderBanner(bannerEl, status)
  renderNavModes()
  if (selected === WORKTREE) void loadDetails(WORKTREE)
}

// ---- Local Changes view ---------------------------------------------------------------------

/** Selection id for the Local Changes view; never a commit hash. */
const WORKTREE = WORKTREE_REV

/** Files with uncommitted changes (staged, unstaged, untracked, conflicted); 0 when clean. */
function localChangesCount(): number {
  return status ? status.staged + status.unstaged + status.untracked + status.conflicts : 0
}

/** Reads status for the shown repo; the newest answer wins. */
async function loadStatus(): Promise<RepoStatus | null> {
  const mine = ++statusSeq
  const path = repo?.path
  if (!path) {
    setStatus(null)
    return null
  }
  try {
    const result: StatusLoad = await orca.plugin.request('repo.status', { path })
    if (mine !== statusSeq || repo?.path !== path) return status
    setStatus(result.ok ? result.status : null)
  } catch {
    if (mine === statusSeq) setStatus(null)
  }
  return status
}

initActions({
  repoPath: () => repo?.path ?? null,
  status: () => status,
  openConflicts: () => {
    openLocalChanges()
    focusConflictOnLoad = true
    if (worktreeView?.node.isConnected) {
      focusConflictOnLoad = false
      worktreeView.selectConflict()
    }
  },
  loadStatus,
  refresh
})

/**
 * A fresh list (first load, another repo) slides in row by row from the top; on a refresh,
 * only commits that were not shown before light up briefly.
 */
function animateArrivals(shown: Set<string>): void {
  if (!moving()) return
  const nodes = [...rowsEl.querySelectorAll<HTMLElement>('.row')]
  if (shown.size === 0) {
    nodes.slice(0, 40).forEach((row, i) => {
      row.style.animationDelay = `${i * 12}ms`
      row.classList.add('enter')
    })
    return
  }
  for (const row of nodes) {
    const hash = row.dataset.hash ?? ''
    if (!shown.has(hash)) row.classList.add('fresh')
  }
}

function setLoading(on: boolean): void {
  loading = on
  refreshEl.disabled = on
  document.body.classList.toggle('loading', on)
}

// ---- Messages ------------------------------------------------------------------------------

function hideMessage(): void {
  messageEl.hidden = true
  messageEl.replaceChildren()
}

function showMessage(title: string, text: string, tone: 'neutral' | 'warning' | 'danger' = 'neutral'): void {
  renderHeader()
  messageEl.className = `message ${tone}`
  messageEl.replaceChildren(el('div', 'title', title), el('p', '', text))
  messageEl.hidden = false
}

function showError(error: unknown): void {
  const e = error as { code?: string; message?: string }
  showMessage('The worker did not answer', `${e.code ?? 'error'}: ${e.message ?? String(error)}`, 'danger')
}

function showPicker(text: string, candidates: Candidate[]): void {
  showMessage('Which repository is this workspace?', `${text} Pick it once; Forca remembers.`, 'warning')
  for (const candidate of candidates) {
    const button = el('button', '', candidate.name)
    button.type = 'button'
    button.append(el('small', '', candidate.path))
    button.addEventListener('click', async () => {
      sessionPick = candidate.path
      await pin(candidate.path)
      void refresh()
    })
    messageEl.append(button)
  }
}

// ---- Rendering -----------------------------------------------------------------------------

const laneColor = (i: number) => `var(--lane-${i % LANE_COLORS})`

/** The first tag on a detached HEAD's commit, when that commit is loaded. */
function detachedTag(): string | undefined {
  const head = commits.find((c) => c.refs.some((r) => r.kind === 'detached'))
  return head?.refs.find((r) => r.kind === 'tag')?.name
}

function renderHeader(): void {
  repoEl.textContent = repo?.name ?? 'Forca'
  // Shown on a detached HEAD too: the dropdown is the way back to a branch.
  branchEl.hidden = !repo
  branchEl.classList.toggle('detached', Boolean(repo && !repo.branch))
  headerCheck.style.display = repo?.branch ? '' : 'none'
  const tag = repo?.branch ? undefined : detachedTag()
  branchNameEl.textContent = repo?.branch ?? tag ?? 'detached'
  branchEl.setAttribute(
    'aria-label',
    repo?.branch
      ? `Branch ${repo.branch}: switch branch or tag`
      : `HEAD is detached${tag ? ` at tag ${tag}` : ''}: switch branch or tag`
  )
  switchRepoEl.classList.toggle('on', pickedRepo)
  const where = repo ? `${repo.path}\n` : ''
  switchRepoEl.title = `${where}${pickedRepo ? 'Picked: not following the focused workspace. Click to change' : 'Click to show another repository'}`
}

// ---- Motion --------------------------------------------------------------------------------
// Short, eased and skipped entirely when the system asks for reduced motion.

const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)'

/** Animates a height change; with `keep`, the end height holds until the caller cancels. */
function tweenHeight(node: HTMLElement, from: number, to: number, keep = false, duration = 200): Animation | null {
  for (const running of node.getAnimations()) running.cancel()
  if (!moving() || Math.abs(from - to) < 1) return null
  return node.animate(
    [
      { height: `${from}px`, overflow: 'hidden' },
      { height: `${to}px`, overflow: 'hidden' }
    ],
    { duration, easing: EASE, fill: keep ? 'forwards' : 'none' }
  )
}

/** Restarts a one-shot CSS animation class on an element. */
function replay(node: Element, cls: string): void {
  node.classList.remove(cls)
  void (node as HTMLElement).offsetWidth
  node.classList.add(cls)
}

let layout: Layout = layoutGraph([])
let graphWidth = 0
let laneStep = 10
const laneX = (col: number) => PAD_X + (col + 0.5) * laneStep
let nodeEls: SVGCircleElement[] = []
let hotRow = -1

/** A stash as a row: its own hash, the commit it was made on as only parent. */
function stashCommit(stash: Stash, withBase: boolean): Commit {
  const name = `stash@{${stash.index}}`
  return {
    hash: stash.hash,
    shortHash: stash.hash.slice(0, 7),
    parents: withBase && stash.base ? [stash.base] : [],
    author: stash.branch ? `on ${stash.branch}` : '',
    authoredAt: stash.createdAt,
    subject: stash.message,
    refs: [{ name, kind: 'stash' }]
  }
}

const stashOf = (hash: string | null | undefined) => (hash ? stashes.find((s) => s.hash === hash) : undefined)
/** A real commit on screen: one the graph loaded, or one a search found deeper in the history. */
const commitOf = (hash: string | null | undefined) =>
  hash ? (commits.find((c) => c.hash === hash) ?? search?.results.find((c) => c.hash === hash)) : undefined

/**
 * Each stash appears above the commit it was made on. A stash whose base is not in the graph
 * (unreachable now) goes last, once all is loaded.
 */
function buildRows(): Commit[] {
  if (stashes.length === 0) return commits
  const loaded = new Set(commits.map((c) => c.hash))
  const above = new Map<string, Commit[]>()
  const adrift: Commit[] = []
  for (const stash of stashes) {
    if (stash.base && loaded.has(stash.base)) {
      const list = above.get(stash.base) ?? []
      list.push(stashCommit(stash, true))
      above.set(stash.base, list)
    } else if (!hasMore) {
      adrift.push(stashCommit(stash, false))
    }
  }
  const list: Commit[] = []
  for (const commit of commits) {
    const mine = above.get(commit.hash)
    if (mine) list.push(...mine)
    list.push(commit)
  }
  return list.concat(adrift)
}

function renderList(): void {
  resetHistoryAvatars()
  // A search lists what it found: those commits are not next to each other in the history, so
  // each is a node on its own, with no lines between them.
  rows = search ? searchRows(search) : buildRows()
  layout = layoutGraph(search ? rows.map((commit) => ({ ...commit, parents: [] })) : rows)
  // Without lanes a colour per node would mean nothing.
  if (search) layout = { ...layout, colors: layout.colors.map(() => 0) }
  const lanes = Math.max(1, layout.width)
  // Fit the usual range of histories into a compact gutter; keep dense lanes individually visible.
  laneStep = Math.max(6, Math.min(10, 104 / lanes))
  graphWidth = PAD_X * 2 + lanes * laneStep
  if (rows.length === 0) {
    const text = !repo
      ? ''
      : !search
        ? 'No commits yet'
        : search.pending
          ? 'Searching…'
          : (search.error ??
            (searchScope === 'branch'
              ? `Nothing on this branch matches "${search.query.trim()}".`
              : `No commit or branch matches "${search.query.trim()}"`))
    const empty = el('div', 'empty', text)
    if (search && !search.pending && !search.error && searchScope === 'branch') {
      const all = el('button', 'link', 'Search all branches')
      all.type = 'button'
      all.addEventListener('click', () => setSearchScope('all'))
      empty.append(' ', all)
    }
    rowsEl.replaceChildren(text ? empty : '')
  } else {
    const rowLanes = rightmostLanes(layout)
    rowsEl.replaceChildren(...rows.map((commit, row) => {
      const indent = laneX(rowLanes[row]) + LABEL_OFFSET
      const node = renderRow(commit, indent, layout.colors[row])
      node.classList.toggle('striped', row % 2 === 1)
      return node
    }))
  }
  if (search) moreEl.hidden = true // no paging while a search lists its results; loadMore shows it again
  if (search?.truncated && rows.length > 0) rowsEl.append(el('div', 'empty', 'Only the newest matches are listed: add a word to narrow it.'))
  placeDetails()
}

/**
 * Draws lanes and nodes. Rows below the expanded commit move down by the details' height, and
 * the lanes run straight through it.
 */
function drawGraph(): void {
  // Follow where the details actually are, not the selection: they stay put while closing.
  const anchor =
    !detailsEl.hidden && detailsEl.parentElement === rowsEl
      ? (detailsEl.previousElementSibling as HTMLElement | null)?.dataset.hash
      : undefined
  const open = anchor ? rows.findIndex((c) => c.hash === anchor) : -1
  const extra = open >= 0 ? detailsEl.offsetHeight : 0
  const y = (row: number) => row * ROW_H + ROW_H / 2 + (open >= 0 && row > open ? extra : 0)

  graphEl.setAttribute('width', String(graphWidth))
  graphEl.setAttribute('height', String(rows.length * ROW_H + extra + (hasMore && !search ? ROW_H : 0)))
  const isStash = rows.map((commit) => commit.refs[0]?.kind === 'stash')
  const paths = layout.edges.map((edge) => {
    const path = svg('path', { d: edgePath(edge, laneX, y, ROW_H), stroke: laneColor(edge.color) })
    if (isStash[edge.fromRow]) path.classList.add('stash')
    return path
  })
  nodeEls = rows.map((commit, row) => {
    const isHead = commit.refs.some((r) => r.kind === 'head' || r.kind === 'detached')
    const isMerge = commit.parents.length > 1
    const node = svg('circle', {
      cx: laneX(layout.cols[row]),
      cy: y(row),
      r: isHead || isMerge ? NODE_R + 1 : NODE_R,
      fill: laneColor(layout.colors[row]),
      stroke: laneColor(layout.colors[row])
    })
    node.classList.toggle('head', isHead)
    node.classList.toggle('merge', isMerge)
    node.classList.toggle('stash', isStash[row])
    node.classList.toggle('hot', row === hotRow)
    node.classList.toggle('picked', commit.hash === selected)
    return node
  })
  graphEl.replaceChildren(...paths, ...nodeEls)
}

/** Grows the node of the row under the pointer. */
function setHotRow(row: number): void {
  if (row === hotRow) return
  nodeEls[hotRow]?.classList.remove('hot')
  hotRow = row
  nodeEls[hotRow]?.classList.add('hot')
}

function renderRow(commit: Commit, indent: number, color: number): HTMLElement {
  const isHead = commit.refs.some((r) => r.kind === 'head' || r.kind === 'detached')
  const isStash = commit.refs[0]?.kind === 'stash'
  const row = el('div', isHead ? 'row head' : isStash ? 'row stash' : 'row')
  row.classList.toggle('remote-history', commit.remoteOnly === true)
  row.style.paddingLeft = `${indent}px`
  row.dataset.hash = commit.hash
  row.setAttribute('role', 'option')
  row.setAttribute('aria-selected', String(commit.hash === selected))
  row.title = `${isStash ? commit.refs[0].name : commit.shortHash} · ${commit.author} · ${new Date(commit.authoredAt).toLocaleString()}\n${commit.subject}${isStash ? '\nStashed changes: right-click to apply, pop or drop' : ''}`
  const refs = renderRefs(commit.refs, color)
  if (refs.length > 0) {
    const badges = el('span', 'refs')
    badges.append(...refs)
    row.append(badges)
  }
  row.append(fill(el('span', 'subject'), commit.subject))
  // The words matched in the body, not the subject: show the line that has them.
  if (commit.excerpt) row.append(fill(el('span', 'excerpt'), commit.excerpt))
  const date = el('span', 'date')
  date.append(
    el('span', 'date-relative', shortAge(commit.authoredAt)),
    el('span', 'date-absolute', Number.isFinite(commit.authoredAt) ? historyDate.format(commit.authoredAt) : '')
  )
  const prefix = search && hashPrefix(search.terms)
  const matchedSha = Boolean(prefix && commit.hash.startsWith(prefix))
  const sha = el('span', matchedSha ? 'hash sha-match' : 'hash')
  sha.title = commit.hash
  sha.append(matchedSha ? el('mark', '', commit.shortHash) : commit.shortHash)
  const author = el('span', 'author')
  if (!isStash) author.append(renderAuthorAvatar(commit.author, commit.avatar, avatarCommit(commit.hash)))
  author.append(el('span', 'author-name', commit.author))
  row.append(author, sha, date)
  return row
}

/** What a badge stands for, so right-clicking it opens that ref's menu. */
const badgeRefs = new WeakMap<Element, { ref: Ref; remotes: string[] }>()

function avatarCommit(hash: string): { path: string; hash: string } | undefined {
  if (repo) return { path: repo.path, hash }
}

function isGitHubRef(name: string): boolean {
  return repo?.githubRemotes?.some((remote) => name.startsWith(`${remote}/`)) ?? false
}

/** A GitHub tracking ref on the same commit gets an icon beside its local branch. */
function renderRefs(refs: Ref[], color: number): HTMLElement[] {
  const remotes = refs.filter((r) => r.kind === 'remote')
  const absorbed = new Set<Ref>()
  const badges: HTMLElement[] = []
  const badge = (ref: Ref, cls: string, label: string, remoteNames: string[] = []) => {
    const node = el('span', `ref ${cls}`)
    const target = { ref, remotes: remoteNames }
    badgeRefs.set(node, target)
    node.style.color = laneColor(color)
    // Hidden remote branches still reach the menu (push goes to them), just not the badge.
    const shown = showRemotes ? remoteNames : []
    const githubRemotes = repo?.githubRemotes ?? []
    const githubTwins = shown.filter((remote) => githubRemotes.includes(remote))
    const title = ref.kind === 'head' ? `${ref.name} (checked out)` : ref.name
    node.title = [title, ...shown.map((r) => `${r}/${ref.name}`)].join(', ')
    if (ref.kind === 'remote' && isGitHubRef(ref.name)) {
      const provider = el('span', 'ref-provider')
      provider.append(githubIcon())
      node.classList.add('has-provider')
      node.append(provider)
    } else if (ref.kind === 'head') {
      node.append(currentBranchIcon())
    } else if (githubTwins.length === 0) {
      node.append(icon(ref.kind === 'detached' ? ICONS.locate : ICONS[ref.kind]))
    }
    node.append(fill(el('span', 'name'), label))
    for (const remote of shown) {
      if (!githubRemotes.includes(remote)) node.append(el('span', 'remote-name', remote))
    }
    if (githubTwins.length === 0) {
      badges.push(node)
      return
    }
    const group = el('span', 'ref-group')
    const provider = el('span', 'ref ref-github')
    provider.style.color = node.style.color
    provider.title = githubTwins.map((remote) => `${remote}/${ref.name}`).join(', ')
    provider.append(githubIcon())
    badgeRefs.set(provider, target)
    group.append(provider, node)
    badges.push(group)
  }
  for (const ref of refs) {
    if (ref.kind === 'head' || ref.kind === 'branch') {
      const twins = remotes.filter((r) => r.name.endsWith(`/${ref.name}`))
      twins.forEach((t) => absorbed.add(t))
      badge(ref, ref.kind === 'head' ? 'head' : 'local-branch', ref.name, twins.map((t) => t.name.slice(0, -ref.name.length - 1)))
    } else if (ref.kind === 'detached') {
      badge(ref, 'head', 'HEAD')
    }
  }
  if (showRemotes) for (const ref of remotes) if (!absorbed.has(ref)) badge(ref, 'remote-only', ref.name)
  for (const ref of refs) if (ref.kind === 'tag') badge(ref, 'tag', ref.name)
  for (const ref of refs) if (ref.kind === 'stash') badge(ref, 'stash', ref.name)
  return badges
}

function shortAge(at: number): string {
  const s = Math.max(0, (Date.now() - at) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`
  if (s < 86400 * 365) return `${Math.floor(s / (86400 * 30))}mo`
  return `${Math.floor(s / (86400 * 365))}y`
}

// ---- Interaction ---------------------------------------------------------------------------

const rowOf = (hash: string) => rowsEl.querySelector<HTMLElement>(`.row[data-hash="${hash}"]`)

/** Selects a commit or Local Changes (null closes the view). */
function select(hash: string | null): void {
  const changed = hash !== selected
  const leavingLocalChanges = selected === WORKTREE && hash !== WORKTREE
  selected = hash
  if (hash !== WORKTREE) focusConflictOnLoad = false
  if (hash) selectionInitialized = true
  renderNavModes()
  for (const row of rowsEl.querySelectorAll<HTMLElement>('.row')) {
    row.setAttribute('aria-selected', String(row.dataset.hash === hash))
  }
  nodeEls.forEach((node, i) => node.classList.toggle('picked', rows[i]?.hash === hash))
  if (!changed) return
  closeChangesPreview()
  if (leavingLocalChanges) {
    worktreeView?.closePreview()
    worktreeView?.setOption(false)
  }
  changesFileKey = null
  syncChangesPreview = null
  placeDetails()
  void loadDetails(selected)
  if (leavingLocalChanges) queueMicrotask(maybeLoadMore)
}

/**
 * Selects a commit and scrolls its row into view when it is loaded. `jump` (a parent link, Show in
 * graph) centres it, so its details open in view, scrolling smoothly and flashing the row so the
 * eye lands on it.
 */
function reveal(hash: string, jump = false): void {
  select(hash)
  const row = rowOf(hash)
  if (!row) return
  // Far away, a smooth scroll only takes long (and a refresh on the way cuts it short): jump there.
  const near = Math.abs(row.getBoundingClientRect().top - listEl.getBoundingClientRect().top) < listEl.clientHeight * 3
  row.scrollIntoView({ block: jump ? 'center' : 'nearest', behavior: jump && near && moving() ? 'smooth' : 'auto' })
  if (jump && moving()) replay(row, 'flash')
}

/** Set while the details open under a new row, so their first content grows from zero. */
let detailsOpening = false
/** The commit the details pane shows. A refresh re-creates the rows but keeps this content. */
let detailsFor: string | null = null

/** Docks the inspector in a wide panel; in the sidebar it unfolds under the selected row. */
function placeDetails(): void {
  const local = selected === WORKTREE
  const row = selected && !local ? rowOf(selected) : null
  historyEl.classList.toggle('show-local-changes', local)
  listEl.hidden = local
  columnsEl.hidden = local || rows.length === 0
  detailsEl.setAttribute('aria-label', local ? 'Local Changes' : 'Commit details')
  if (selected && !local && !row) {
    selected = null // gone after a refresh (rebased, branch deleted)
    renderNavModes()
  }
  if (local || dockDetails.matches) {
    if (!local && !row) {
      hideDetails()
      return
    }
    for (const running of detailsEl.getAnimations()) running.cancel()
    if (detailsFor !== selected) {
      detailsFor = selected
      detailsEl.replaceChildren()
    }
    detailsOpening = false
    detailsEl.style.height = ''
    detailsEl.style.marginLeft = ''
    detailsEl.classList.add('docked')
    if (detailsEl.parentElement !== historyEl) historyEl.append(detailsEl)
    detailsEl.hidden = false
    inspectorSplitter.hidden = local
    syncInspectorSize()
    drawGraph()
    return
  }
  inspectorSplitter.hidden = true
  if (detailsEl.classList.contains('docked')) {
    detailsEl.classList.remove('docked')
    if (!row) {
      hideDetails()
      return
    }
  }
  if (row) {
    if (detailsEl.hidden || detailsFor !== selected) {
      detailsFor = selected
      // Collapsed until its first content arrives, then it grows to fit (morphDetails).
      detailsOpening = true
      for (const running of detailsEl.getAnimations()) running.cancel()
      detailsEl.replaceChildren()
      detailsEl.style.height = '0px'
    } else if (detailsEl.getAnimations().length > 0) {
      // Reopened while folding: grow back from where it is instead of finishing the fold.
      const from = detailsEl.offsetHeight
      for (const running of detailsEl.getAnimations()) running.cancel()
      tweenHeight(detailsEl, from, detailsEl.offsetHeight)
    }
    detailsEl.style.marginLeft = `${graphWidth}px`
    row.after(detailsEl)
    detailsEl.hidden = false
  } else if (!detailsEl.hidden && detailsEl.isConnected && moving()) {
    const closing = tweenHeight(detailsEl, detailsEl.offsetHeight, 0, true, 160)
    if (closing) closing.onfinish = () => hideDetails()
    else hideDetails()
    return
  } else {
    hideDetails()
    return
  }
  drawGraph()
}

function hideDetails(): void {
  closeChangesPreview()
  changesFileKey = null
  syncChangesPreview = null
  for (const running of detailsEl.getAnimations()) running.cancel()
  detailsOpening = false
  detailsFor = null
  detailsEl.style.height = ''
  detailsEl.hidden = true
  inspectorSplitter.hidden = true
  if (detailsEl.parentElement !== historyEl) historyEl.append(detailsEl)
  detailsEl.replaceChildren()
  drawGraph()
}

/** Renders new details content and animates the height from what was shown to what is. */
function morphDetails(render: () => void): void {
  const from = detailsOpening ? 0 : detailsEl.offsetHeight
  detailsOpening = false
  detailsEl.style.height = ''
  render()
  if (selected !== WORKTREE && !dockDetails.matches) tweenHeight(detailsEl, from, detailsEl.offsetHeight)
}

// ---- Commit details ------------------------------------------------------------------------
// A commit's details never change, so they are cached per hash until the repo switches.

const detailsCache = new Map<string, CommitDetails>()
let detailsSeq = 0

async function loadDetails(hash: string | null): Promise<void> {
  const mine = ++detailsSeq
  if (!hash || !repo) return
  if (hash === WORKTREE) return loadWorktree(mine, repo.path)
  const cached = detailsCache.get(hash)
  if (cached) {
    renderDetails(cached)
    return
  }
  // Most answers come back within a few frames: only say "Loading…" when one does not.
  const slow = setTimeout(() => {
    if (mine === detailsSeq) renderDetailsMessage('pending', 'Loading…')
  }, 150)
  try {
    const untracked = stashOf(hash)?.untracked
    const result: DetailsLoad = await orca.plugin.request('commit.details', { path: repo.path, hash, ...(untracked ? { untracked } : {}) })
    clearTimeout(slow)
    if (mine !== detailsSeq) return
    if (!result.ok) {
      renderDetailsMessage('error', result.message)
      return
    }
    detailsCache.set(hash, result.details)
    renderDetails(result.details)
  } catch (error) {
    clearTimeout(slow)
    if (mine !== detailsSeq) return
    const e = error as { code?: string; message?: string }
    renderDetailsMessage('error', `${e.code ?? 'error'}: ${e.message ?? String(error)}`)
  }
}

/** Uncommitted changes move with every save: never cached, re-read on each status change. */
async function loadWorktree(mine: number, path: string): Promise<void> {
  const slow = setTimeout(() => {
    if (mine === detailsSeq && detailsEl.childElementCount === 0) renderDetailsMessage('pending', 'Loading…')
  }, 150)
  try {
    const result: WorktreeLoad = await orca.plugin.request('worktree.changes', { path })
    clearTimeout(slow)
    if (mine !== detailsSeq || selected !== WORKTREE) return
    if (result.ok) renderWorktree(result.changes)
    else renderDetailsMessage('error', result.message)
  } catch (error) {
    clearTimeout(slow)
    if (mine !== detailsSeq) return
    const e = error as { code?: string; message?: string }
    renderDetailsMessage('error', `${e.code ?? 'error'}: ${e.message ?? String(error)}`)
  }
}

let worktreeView: ReturnType<typeof createWorktreeView> | null = null
let focusConflictOnLoad = false

function renderWorktree(changes: WorktreeChanges): void {
  if (!repo) return
  worktreeView ??= createWorktreeView({
    path: repo.path,
    wide: () => dockDetails.matches,
    renderFile,
    renderTree: (files, makeFile) => renderFolderContents(buildTree(files, (file) => file.path), makeFile),
    openDiff: (file, layer, opener) => openDiff(file, WORKTREE, opener, layer)
  })
  if (worktreeView.node.parentElement !== detailsEl) detailsEl.replaceChildren(detailsControls(), worktreeView.node)
  worktreeView.update(changes, status)
  if (focusConflictOnLoad) {
    focusConflictOnLoad = false
    worktreeView.selectConflict()
  }
}

/** Top-right of the details: the row's actions (⋯) and close. */
function detailsControls(tabs?: HTMLElement): HTMLElement {
  const controls = el('div', 'details-controls')
  controls.append(tabs ?? el('span', 'details-title', selected === WORKTREE ? 'Local Changes' : stashOf(selected) ? 'Stash' : 'Commit'))
  const more = el('button', 'icon details-more')
  more.type = 'button'
  more.title = 'Actions (right-click a row or badge, or Shift+F10)'
  more.setAttribute('aria-label', 'Actions')
  more.setAttribute('aria-haspopup', 'menu')
  more.append(icon(ICONS.more))
  more.addEventListener('click', () => openSelectedMenu(more))
  const close = el('button', 'icon details-close')
  close.type = 'button'
  close.title = 'Close (Esc)'
  close.setAttribute('aria-label', selected === WORKTREE ? 'Close Local Changes' : 'Close commit details')
  close.append(icon(ICONS.close))
  close.addEventListener('click', () => {
    select(null)
    listEl.focus()
  })
  if (search && selected) {
    const hash = selected
    const locate = el('button', 'icon details-locate')
    locate.type = 'button'
    locate.title = 'Show in graph'
    locate.setAttribute('aria-label', 'Show in graph')
    locate.append(icon(ICONS.locate))
    locate.addEventListener('click', () => void showInGraph(hash))
    controls.append(locate)
  }
  controls.append(more, close)
  return controls
}

function renderDetailsMessage(tone: 'pending' | 'error', text: string): void {
  morphDetails(() => detailsEl.replaceChildren(detailsControls(), el('p', tone, text)))
}

/** Two columns when there is room (commit info | changed files), stacked in the sidebar. */
function renderDetails(d: CommitDetails): void {
  const info = el('div', 'details-info')
  const meta = el('dl', 'details-meta')
  const field = (label: string, ...value: Node[]) => {
    const dd = el('dd', '')
    dd.append(...value)
    meta.append(el('dt', '', `${label}:`), dd)
  }
  const stash = stashOf(d.hash)
  if (stash) {
    // A stash is a merge of helper commits; what matters is where it was made and when.
    field('Stash', el('span', 'mono', `stash@{${stash.index}}`))
    if (stash.base) field('Made on', parentLink(stash.base))
    if (stash.branch) field('Branch', el('span', '', stash.branch))
    field('Date', el('span', '', fullDate(stash.createdAt)))
    info.append(meta, fill(el('pre', 'details-message'), stash.message))
  } else {
    field('Commit', el('span', 'mono', d.hash))
    if (d.parents.length > 0) field(d.parents.length > 1 ? 'Parents' : 'Parent', ...d.parents.map(parentLink))
    field('Author', renderAuthorAvatar(d.author, commitOf(d.hash)?.avatar, avatarCommit(d.hash), false), ...person(d.author, d.authorEmail))
    field('Author Date', el('span', '', fullDate(d.authoredAt)))
    field('Committer', ...person(d.committer, d.committerEmail))
    field('Committer Date', el('span', '', fullDate(d.committedAt)))
    info.append(meta, fill(el('pre', 'details-message'), d.message))
  }

  const mergeBase = !stash && d.parents.length > 1 && d.comparedTo ? d.comparedTo : undefined
  renderInspector(info, d.files, d.filesTruncated, d.hash, mergeBase)
}

type InspectorTab = 'commit' | 'changes'
let inspectorTab: InspectorTab = 'commit'
let changesFilter = ''
let changesFileKey: string | null = null
let syncChangesPreview: (() => void) | null = null
let changesDiff: DiffView | null = null
let previewKey: string | null = null

function closeChangesPreview(): void {
  changesDiff?.close()
  previewKey = null
}

function renderInspector(info: HTMLElement, files: FileChange[], truncated: boolean, rev: string, mergeBase?: string): void {
  const restoreFilter = document.activeElement?.id === 'changes-filter'
  const tabList = el('div', 'details-tabs')
  tabList.setAttribute('role', 'tablist')
  tabList.setAttribute('aria-label', 'Commit inspector')
  const commitPanel = el('div', 'details-grid')
  const changesPanel = el('div', 'changes-panel')
  const tabs = [
    { id: 'commit', node: el('button', 'details-tab', 'Commit'), panel: commitPanel },
    { id: 'changes', node: el('button', 'details-tab', 'Changes'), panel: changesPanel }
  ] as const
  syncChangesPreview = null

  function activate(id: InspectorTab): void {
    inspectorTab = id
    for (const tab of tabs) {
      const active = tab.id === id
      tab.node.tabIndex = active ? 0 : -1
      tab.node.setAttribute('aria-selected', String(active))
      tab.panel.hidden = !active
    }
    if (id === 'commit') {
      if (!commitPanel.hasChildNodes()) commitPanel.append(info, renderFiles(files, truncated, rev, mergeBase))
      closeChangesPreview()
    } else {
      if (syncChangesPreview) syncChangesPreview()
      else syncChangesPreview = mountChanges(changesPanel, files, truncated, rev, mergeBase)
    }
  }

  for (const [index, tab] of tabs.entries()) {
    tab.node.type = 'button'
    tab.node.id = `${tab.id}-inspector-tab`
    tab.node.setAttribute('role', 'tab')
    tab.node.setAttribute('aria-controls', `${tab.id}-inspector-panel`)
    tab.panel.id = `${tab.id}-inspector-panel`
    tab.panel.setAttribute('role', 'tabpanel')
    tab.panel.setAttribute('aria-labelledby', tab.node.id)
    if (tab.id === 'commit') tab.panel.tabIndex = 0
    tab.node.addEventListener('click', () => activate(tab.id))
    tab.node.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      const next = tabs[event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index]
      activate(next.id)
      next.node.focus()
    })
    tabList.append(tab.node)
  }
  morphDetails(() => {
    detailsEl.replaceChildren(detailsControls(tabList), commitPanel, changesPanel)
    activate(inspectorTab)
  })
  if (restoreFilter) changesPanel.querySelector('input')?.focus({ preventScroll: true })
}

function mountChanges(panel: HTMLElement, files: FileChange[], truncated: boolean, rev: string, mergeBase?: string): () => void {
  const commit = commitOf(rev)
  const summary = el('div', 'changes-summary')
  if (commit) {
    summary.append(
      el('span', '', commit.author),
      el('span', 'mono', commit.shortHash),
      el('span', '', fullDate(commit.authoredAt)),
      el('span', 'changes-subject', commit.subject)
    )
    summary.title = commit.subject
  } else {
    summary.textContent = 'Stash'
  }
  const split = el('div', 'changes-split')
  const filesPane = el('div', 'changes-files')
  const filterBar = el('div', 'changes-filter')
  const input = el('input', 'input')
  input.type = 'search'
  input.id = 'changes-filter'
  input.placeholder = 'Filter'
  input.autocomplete = 'off'
  input.spellcheck = false
  input.setAttribute('aria-label', 'Filter changed files by name or path')
  input.value = changesFilter
  filterBar.append(icon(ICONS.search), input)
  const list = el('div', 'changes-file-list')
  filesPane.append(filterBar, list)
  const preview = el('div', 'changes-preview')
  const empty = el('p', 'pending', 'Select a file to see its diff.')
  preview.append(empty)
  split.append(filesPane, preview)
  panel.append(summary, split)

  const keyOf = (file: FileChange) => JSON.stringify([file.rev ?? rev, file.path, file.from])
  let matches: FileChange[] = []
  const buttons = new Map<FileChange, HTMLButtonElement>()
  let activeFile: FileChange | null = null
  function pick(file: FileChange, opener?: HTMLButtonElement): void {
    const old = activeFile && buttons.get(activeFile)
    if (old) old.removeAttribute('aria-current')
    activeFile = file
    changesFileKey = keyOf(file)
    buttons.get(file)?.setAttribute('aria-current', 'true')
    if (!dockDetails.matches) {
      if (opener) openDiff(file, file.rev ?? rev, opener)
      return
    }
    if (!repo) return
    changesDiff ??= createDiffView({ embedded: true })
    if (changesDiff.node.parentElement !== preview) preview.append(changesDiff.node)
    empty.hidden = true
    if (previewKey === changesFileKey) return
    previewKey = changesFileKey
    changesDiff.open({ path: repo.path, rev: file.rev ?? rev, file: file.path, ...(file.from ? { from: file.from } : {}) })
  }

  function sync(): void {
    if (panel.hidden) return
    if (!dockDetails.matches) closeChangesPreview()
    const file = matches.find((entry) => keyOf(entry) === changesFileKey) ?? buttons.keys().next().value
    if (file && (dockDetails.matches || changesFileKey === keyOf(file))) pick(file)
    else {
      closeChangesPreview()
      empty.hidden = false
    }
  }

  function filterFiles(): void {
    const query = input.value.trim().toLowerCase()
    changesFilter = input.value
    matches = query ? files.filter((file) => file.path.toLowerCase().includes(query) || file.from?.toLowerCase().includes(query)) : files
    buttons.clear()
    activeFile = null
    if (query && matches.length === 0) {
      const message = el('p', 'pending', 'No changed files match this filter.')
      message.setAttribute('role', 'status')
      list.replaceChildren(message)
    } else {
      list.replaceChildren(renderFiles(matches, truncated && !query, rev, mergeBase, (file) => {
        const button = renderHistoricalFile(file, rev, (opener) => pick(file, opener), () => {
          if (input.value) {
            input.value = ''
            filterFiles()
          }
          const current = buttons.get(file)
          if (current) revealFileInTree(current)
        })
        buttons.set(file, button)
        return button
      }))
    }
    if (truncated && query) list.append(el('p', 'pending', `Only the first ${files.length} changed files were searched.`))
    sync()
  }

  input.addEventListener('input', filterFiles)
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && input.value) {
      event.preventDefault()
      event.stopPropagation()
      input.value = ''
      filterFiles()
    }
  })
  filterFiles()
  return sync
}

function person(name: string, email: string): Node[] {
  return email ? [el('span', '', name), el('span', 'email', ` <${email}>`)] : [el('span', '', name)]
}

const fullDate = (at: number) => {
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? '' : inspectorDate.format(date)
}

function parentLink(hash: string): HTMLElement {
  const link = el('button', 'parent mono', hash)
  link.type = 'button'
  if (search) {
    // The parent is not among the results: go find it in the graph.
    link.title = 'Show in graph'
    link.addEventListener('click', () => void showInGraph(hash))
    return link
  }
  link.title = rows.some((c) => c.hash === hash) ? 'Show this commit' : 'Not loaded yet: scroll down to load it'
  link.addEventListener('click', () => reveal(hash, true))
  return link
}

// ---- Changed files as a folder tree ----------------------------------------------------------

interface Folder<T> {
  name: string
  folders: Map<string, Folder<T>>
  entries: T[]
}

function buildTree<T>(entries: T[], pathOf: (entry: T) => string): Folder<T> {
  const root: Folder<T> = { name: '', folders: new Map(), entries: [] }
  for (const entry of entries) {
    let folder = root
    for (const part of pathOf(entry).split('/').slice(0, -1)) {
      let next = folder.folders.get(part)
      if (!next) {
        next = { name: part, folders: new Map(), entries: [] }
        folder.folders.set(part, next)
      }
      folder = next
    }
    folder.entries.push(entry)
  }
  return root
}

/** A folder whose only content is one folder merges into it: `apps / web / src`. */
function compact(folder: Folder<FileChange>): { label: string; folder: Folder<FileChange> } {
  const names = [folder.name]
  while (folder.entries.length === 0 && folder.folders.size === 1) {
    folder = folder.folders.values().next().value as Folder<FileChange>
    names.push(folder.name)
  }
  return { label: names.join(' / '), folder }
}

const STATUS_NAMES: Record<FileChange['status'], string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Type changed',
  U: 'Unmerged',
  X: 'Changed'
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' })
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** Folders first, then files, each by name; every folder folds on click. */
function renderFolderContents(folder: Folder<FileChange>, makeFile: (file: FileChange) => HTMLElement): HTMLElement {
  const list = el('ul', 'tree')
  for (const child of [...folder.folders.values()].sort((a, b) => byName(a.name, b.name))) {
    const { label, folder: shown } = compact(child)
    const item = el('li', '')
    const toggle = el('button', 'tree-row folder')
    toggle.type = 'button'
    toggle.setAttribute('aria-expanded', 'true')
    toggle.append(chevron(), treeIcon('folder'), el('span', 'name', label))
    const contents = renderFolderContents(shown, makeFile)
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true'
      toggle.setAttribute('aria-expanded', String(open))
      if (open) {
        contents.hidden = false
        tweenHeight(contents, 0, contents.offsetHeight, false, 160)
      } else {
        const folding = tweenHeight(contents, contents.offsetHeight, 0, true, 140)
        const done = () => {
          for (const running of contents.getAnimations()) running.cancel()
          contents.hidden = toggle.getAttribute('aria-expanded') !== 'true'
        }
        if (folding) folding.onfinish = done
        else done()
      }
    })
    item.append(toggle, contents)
    list.append(item)
  }
  for (const file of [...folder.entries].sort((a, b) => byName(baseName(a.path), baseName(b.path)))) {
    const item = el('li', '')
    item.append(makeFile(file))
    list.append(item)
  }
  return list
}

/** Opens a file's diff in place of the list: `rev` is the commit, or `WORKTREE` for uncommitted changes. */
function openDiff(file: FileChange, rev: string, opener: HTMLElement, layer?: 'staged' | 'unstaged'): void {
  if (!repo) return
  diffView.open({ path: repo.path, rev, file: file.path, from: file.from, layer }, opener)
}

/** A file of a commit, or of the uncommitted changes (`rev` is `WORKTREE`): a click opens its diff. */
function renderFile(file: FileChange, open: (opener: HTMLButtonElement, event: MouseEvent) => void): HTMLButtonElement {
  const item = el('button', `tree-row file s-${file.status}${file.untracked ? ' untracked' : ''}`)
  item.type = 'button'
  const what = file.status === 'U' ? 'Merge conflict' : file.untracked ? 'Untracked' : STATUS_NAMES[file.status]
  item.title = `${what}: ${file.from ? `${file.from} → ${file.path}` : file.path}\n${file.status === 'U' ? 'Click to review the conflict' : 'Click to open the diff'}`
  item.addEventListener('click', (event) => open(item, event))
  if (file.status === 'U') item.append(icon(ICONS.warning, 'file-conflict-icon'))
  item.append(treeIcon('file'), el('span', 'name', baseName(file.path)))
  if (file.from) item.append(el('span', 'from', `← ${file.from}`))
  if (file.added !== null) {
    const stat = el('span', 'stat')
    stat.append('(', el('span', 'plus', `+${file.added}`), ' | ', el('span', 'minus', `-${file.deleted}`), ')')
    item.append(stat)
  } else {
    item.append(el('span', 'stat', 'binary'))
  }
  return item
}

function revealFileInTree(button: HTMLButtonElement): void {
  for (let parent = button.parentElement; parent; parent = parent.parentElement) {
    if (parent.classList.contains('tree') && parent.hidden) {
      const folder = parent.previousElementSibling
      if (folder instanceof HTMLButtonElement && folder.getAttribute('aria-expanded') === 'false') folder.click()
    }
  }
  button.scrollIntoView({ block: 'nearest' })
  button.focus({ preventScroll: true })
}

function renderHistoricalFile(
  file: FileChange, rev: string, open: (opener: HTMLButtonElement) => void, inTree?: () => void
): HTMLButtonElement {
  const button = renderFile(file, open)
  if (repo && rev !== WORKTREE) {
    const { path } = repo
    bindFileMenu(button, {
      path, rev, file, inTree: inTree ?? (() => revealFileInTree(button)),
      showCommit: (hash) => { if (repo?.path === path) void showInGraph(hash) }
    })
  }
  return button
}

function chevron(): SVGSVGElement {
  const node = svg('svg', { viewBox: '0 0 16 16', class: 'chevron', 'aria-hidden': 'true' })
  node.append(svg('path', { d: 'M6 4l4 4-4 4' }))
  return node
}

function treeIcon(kind: 'folder' | 'file'): SVGSVGElement {
  const node = svg('svg', { viewBox: '0 0 16 16', class: `tree-icon ${kind}`, 'aria-hidden': 'true' })
  node.append(svg('path', { d: kind === 'folder' ? 'M1.5 3.5h5l1.5 1.5h6.5v8h-13z' : 'M3.5 1.5h6l3 3v10h-9z' }))
  return node
}

/**
 * `rev` is what a click on a file diffs: the commit, or `WORKTREE`. `mergeBase` labels a merge's
 * list with the first parent it is compared with.
 */
function renderFiles(
  files: FileChange[],
  truncated: boolean,
  rev: string,
  mergeBase?: string,
  makeFile = (file: FileChange) => renderHistoricalFile(file, rev, (opener) => openDiff(file, file.rev ?? rev, opener))
): HTMLElement {
  const section = el('div', 'details-files')
  const added = files.reduce((sum, f) => sum + (f.added ?? 0), 0)
  const deleted = files.reduce((sum, f) => sum + (f.deleted ?? 0), 0)
  const head = el('div', 'files-head')
  const count = `${files.length}${truncated ? '+' : ''} ${files.length === 1 ? 'file' : 'files'}`
  head.append(el('span', '', count), el('span', 'plus', `+${added}`), el('span', 'minus', `-${deleted}`))
  if (mergeBase) {
    const against = el('span', 'against', `vs ${mergeBase.slice(0, 7)}`)
    against.title = 'A merge is compared with its first parent'
    head.append(against)
  }
  section.append(head)
  if (files.length === 0) {
    section.append(el('p', 'pending', 'No file changes.'))
    return section
  }
  section.append(renderFolderContents(buildTree(files, (file) => file.path), makeFile))
  if (truncated) section.append(el('p', 'pending', `Only the first ${files.length} files are listed.`))
  return section
}

// The details change height as they load, wrap or fold folders: keep the lanes in step.
new ResizeObserver(() => {
  if (!detailsEl.hidden && detailsEl.parentElement === rowsEl) drawGraph()
}).observe(detailsEl)

dockDetails.addEventListener('change', () => {
  placeDetails()
  syncChangesPreview?.()
  if (selected === WORKTREE) worktreeView?.syncDiff()
  selectDefaultCommit()
  const row = selected ? rowOf(selected) : null
  row?.scrollIntoView({ block: 'nearest' })
  maybeLoadMore()
})

wideNav.addEventListener('change', () => void loadRefNav())
refFilterEl.addEventListener('input', renderRefNav)
function openLocalChanges(): void {
  ++jumpSeq
  diffView.close()
  searchInputEl.value = ''
  setQuery('')
  closeSearch()
  select(WORKTREE)
}
localChangesEl.addEventListener('click', openLocalChanges)
bindNavMenu(localChangesEl, worktreeMenu)
allCommitsEl.addEventListener('click', () => {
  const head = headCommit()
  if (head) void showInGraph(head.hash)
  else {
    searchInputEl.value = ''
    setQuery('')
    closeSearch()
    select(null)
  }
})

function maybeLoadMore(): void {
  if (search || selected === WORKTREE) return
  if (listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - ROW_H * 10) void loadMore()
}

rowsEl.addEventListener('click', (event) => {
  const row = (event.target as Element).closest<HTMLElement>('.row')
  // The docked inspector stays put; in the sidebar, clicking again folds the inline details.
  if (!row?.dataset.hash || event.detail > 1) return
  ++jumpSeq
  select(row.dataset.hash === selected && !dockDetails.matches ? null : row.dataset.hash)
  if (selected && dockDetails.matches) row.scrollIntoView({ block: 'nearest' })
})

rowsEl.addEventListener('dblclick', (event) => {
  const target = event.target as Element
  const row = target.closest<HTMLElement>('.row')
  const commit = commitOf(row?.dataset.hash)
  if (!commit || stashOf(commit.hash)) return
  event.preventDefault()
  const badge = target.closest('.ref')
  const explicit = badge ? badgeRefs.get(badge)?.ref : undefined
  void checkoutRow(commit, { x: event.clientX, y: event.clientY }, explicit, { returnFocus: listEl })
})

// Right-click: a badge opens its ref's menu, anywhere else on a row the commit's. It leaves the
// selection and the details as they are; the row is only outlined while its menu is open.
rowsEl.addEventListener('contextmenu', (event) => {
  const target = event.target as Element
  const row = target.closest<HTMLElement>('.row')
  const hash = row?.dataset.hash
  const commit = commitOf(hash)
  const stash = stashOf(hash)
  if (!row || !(commit || stash)) return
  event.preventDefault()
  const at = { x: event.clientX, y: event.clientY }
  const options = { returnFocus: listEl, onClose: () => row.classList.remove('menu-target') }
  row.classList.add('menu-target')
  const badge = target.closest('.ref')
  const info = badge ? badgeRefs.get(badge) : undefined
  if (stash) stashMenu(stash, at, options)
  else if (commit && info && info.ref.kind !== 'detached') refMenu(info.ref, info.remotes, commit.hash, at, options)
  else if (commit) commitMenu(commit, at, options)
})

/** The selected commit's menu, opened from the keyboard or the details' ⋯ button. */
function openSelectedMenu(anchor?: Element): void {
  if (selected === WORKTREE) {
    const box = (anchor ?? localChangesEl).getBoundingClientRect()
    worktreeMenu({ x: box.left, y: box.bottom }, { returnFocus: anchor instanceof HTMLElement ? anchor : localChangesEl })
    return
  }
  const commit = commitOf(selected)
  const stash = stashOf(selected)
  const row = selected ? rowOf(selected) : null
  if (!row) return
  const box = (anchor ?? row).getBoundingClientRect()
  const at = { x: anchor ? box.right - 4 : box.left + Number.parseFloat(row.style.paddingLeft), y: box.bottom }
  if (stash) stashMenu(stash, at, { returnFocus: listEl })
  else if (commit) commitMenu(commit, at, { returnFocus: listEl })
}

listEl.addEventListener('keydown', (event) => {
  if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    event.preventDefault()
    openSelectedMenu()
  }
})

rowsEl.addEventListener('mouseover', (event) => {
  const row = (event.target as Element).closest<HTMLElement>('.row')
  setHotRow(row ? rows.findIndex((c) => c.hash === row.dataset.hash) : -1)
})
rowsEl.addEventListener('mouseleave', () => setHotRow(-1))

listEl.addEventListener('keydown', (event) => {
  if (event.target !== listEl || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
  event.preventDefault()
  const index = rows.findIndex((c) => c.hash === selected)
  if (event.key === 'ArrowUp' && index <= 0 && !searchBoxEl.hidden) {
    searchInputEl.focus()
    return
  }
  const next = Math.min(rows.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))
  if (!rows[next]) return
  reveal(rows[next].hash)
})

searchEl.append(icon(ICONS.search))
optionsEl.append(icon(ICONS.options))
searchClearEl.append(icon(ICONS.close))
searchScopeEl.append(icon(ICONS.branch))
tooltip(searchScopeEl, () => ({
  label: searchScope === 'branch' ? `Searching only ${repo?.branch ?? 'HEAD'}: click to search all branches` : 'Search only the current branch'
}))
searchScopeEl.addEventListener('click', () => setSearchScope(searchScope === 'all' ? 'branch' : 'all'))
optionsEl.classList.toggle('active', !showRemotes)
tooltip(searchEl, () => (searchBoxEl.hidden ? { label: search ? `Searching "${search.query.trim()}"` : 'Search commits and branches' } : null))
tooltip(optionsEl, () => ({ label: showRemotes ? 'View options' : 'View options: remote branches are hidden' }))

searchEl.addEventListener('click', () => (searchBoxEl.hidden ? openSearch() : closeSearch()))
searchInputEl.addEventListener('input', () => setQuery(searchInputEl.value))
searchClearEl.addEventListener('click', () => {
  searchInputEl.value = ''
  setQuery('')
  searchInputEl.focus()
})
searchBoxEl.addEventListener('keydown', async (event) => {
  if (event.key === 'Escape') {
    // First Escape clears the words, the next closes the box.
    event.preventDefault()
    event.stopPropagation()
    if (searchInputEl.value !== '') {
      searchInputEl.value = ''
      setQuery('')
    } else {
      closeSearch()
      searchEl.focus()
    }
  } else if (event.key === 'Enter' || event.key === 'ArrowDown') {
    // Into the results.
    event.preventDefault()
    if (search?.pending) {
      if (event.key !== 'Enter') return
      const query = search.query
      if (searchTimer) clearTimeout(searchTimer)
      await runSearch()
      if (document.activeElement !== searchInputEl || search?.query !== query || search.pending) return
    }
    if (rows[0]) {
      listEl.focus()
      reveal(rows[0].hash)
    }
  }
})
document.addEventListener('keydown', (event) => {
  if (document.querySelector('dialog[open]')) return
  if (selected === WORKTREE) worktreeView?.keydown(event)
  if (event.defaultPrevented) return
  const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement
  if (((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') || (event.key === '/' && !typing && !event.ctrlKey && !event.metaKey && !event.altKey)) {
    event.preventDefault()
    openSearch()
  }
})
document.addEventListener('keyup', (event) => worktreeView?.setOption(event.altKey && selected === WORKTREE))
window.addEventListener('blur', () => worktreeView?.setOption(false))

optionsEl.addEventListener('click', () => {
  const box = optionsEl.getBoundingClientRect()
  openMenu(
    [
      { heading: 'View' },
      {
        label: 'Show remote branches',
        checked: showRemotes,
        toggle: true,
        hint: showRemotes ? undefined : 'off',
        run: () => setShowRemotes(!showRemotes)
      }
    ],
    { x: box.right - 200, y: box.bottom + 4 },
    { below: true, returnFocus: optionsEl }
  )
})

document.addEventListener('keydown', (event) => {
  // A menu or dialog that handled Escape already marked it.
  if (event.key === 'Escape' && selected && !event.defaultPrevented && !document.querySelector('dialog[open]')) {
    select(null)
    listEl.focus()
  }
})

listEl.addEventListener('scroll', maybeLoadMore, { passive: true })
refreshEl.addEventListener('click', () => void refresh())
switchRepoEl.addEventListener('click', () => void openRepoMenu())
tooltip(refreshEl, () => ({ label: 'Reload the graph and the status' }))
initBranchSwitcher(branchEl)

orca.plugin.on('repo.changed', () => {
  void refresh()
  if (repo) {
    diffView.refreshWorktree(repo.path)
    changesDiff?.refreshWorktree(repo.path)
  }
})
// A file was saved or deleted: refresh the Local Changes count and any open diff.
orca.plugin.on('worktree.changed', (payload: { path: string }) => {
  if (payload.path !== repo?.path) return
  void loadStatus()
  diffView.refreshWorktree(payload.path)
  changesDiff?.refreshWorktree(payload.path)
})
// Fires when focus moves to another workspace (its first delivery on subscribe is not relied on).
orca.on('workspace.changed', () => {
  sessionPick = null
  void refresh()
})
void refresh()

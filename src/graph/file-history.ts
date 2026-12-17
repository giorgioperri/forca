import type { FileBlameLoad, FileHistoryLoad, FileRevision } from '../types.ts'
import { renderAuthorAvatar } from './author-avatar.ts'
import { createDiffView } from './diffview.ts'
import { el, icon, ICONS } from './dom.ts'
import { orca } from './frame.ts'

type Mode = 'history' | 'blame'
const PAGE = 100
const dateLabel = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

export interface HistoricalFile { path: string; rev: string; file: string }

export function openFileHistory(target: HistoricalFile, initial: Mode, showCommit: (hash: string) => void): void {
  const dialog = el('dialog', 'file-history-dialog')
  dialog.setAttribute('aria-label', `${initial === 'history' ? 'History' : 'Blame'}: ${target.file}`)
  const header = el('div', 'file-history-header')
  const title = el('strong', '', target.file)
  title.title = target.file
  const tabs = el('div', 'file-history-tabs')
  const historyTab = el('button', 'button', 'History')
  const blameTab = el('button', 'button', 'Blame')
  const close = el('button', 'icon')
  close.setAttribute('aria-label', 'Close file history')
  close.append(icon(ICONS.close))
  const openCommit = el('button', 'button', 'Show Commit')
  tabs.append(historyTab, blameTab)
  header.append(title, tabs, openCommit, close)

  const timeline = el('div', 'file-timeline')
  const split = el('div', 'file-history-split')
  const list = el('div', 'file-revisions')
  const preview = el('div', 'file-revision-preview')
  const diff = createDiffView({ embedded: true })
  preview.append(diff.node)
  split.append(list, preview)
  const blame = el('div', 'file-blame')
  dialog.append(header, timeline, split, blame)

  let mode: Mode = initial
  let revisions: FileRevision[] = []
  let selected: string | null = null
  let loaded = 0
  let hasMore = false
  let loading = false
  let blameLoaded = false
  let firstDate = 0
  let lastDate = 0
  const revisionButtons = new Map<string, HTMLButtonElement>()

  function jump(hash: string): void {
    dialog.close()
    showCommit(hash)
  }

  function select(revision: FileRevision, scroll = false): void {
    const changed = selected !== revision.commit.hash
    selected = revision.commit.hash
    for (const [hash, button] of revisionButtons) button.setAttribute('aria-pressed', String(hash === selected))
    if (scroll) revisionButtons.get(selected)?.scrollIntoView({ block: 'nearest' })
    openCommit.disabled = false
    const active = timeline.querySelector<HTMLElement>('.timeline-picked')
    if (active) active.style.left = `${timePosition(revision.commit.authoredAt)}%`
    if (!changed && diff.isOpen()) return
    diff.open({
      path: target.path, rev: selected, file: revision.file.path,
      ...(revision.file.from ? { from: revision.file.from } : {})
    })
  }

  function timePosition(time: number): number {
    return firstDate === lastDate || !Number.isFinite(time) ? 100 : ((time - firstDate) / (lastDate - firstDate)) * 100
  }

  function renderTimeline(): void {
    timeline.replaceChildren()
    if (!revisions.length) return
    const dates = revisions.map(({ commit }) => commit.authoredAt).filter(Number.isFinite)
    firstDate = dates.length ? Math.min(...dates) : 0
    lastDate = dates.length ? Math.max(...dates) : 0
    const track = el('div', 'timeline-track')
    const mark = el('span', 'timeline-picked')
    const yearLabels = el('div', 'timeline-years')
    const years = new Map<number, FileRevision>()
    for (const revision of revisions) {
      const { authoredAt } = revision.commit
      if (!Number.isFinite(authoredAt)) continue
      const tick = el('span', 'timeline-tick')
      tick.style.left = `${timePosition(authoredAt)}%`
      track.append(tick)
      years.set(new Date(authoredAt).getFullYear(), revision)
    }
    track.append(mark)
    track.setAttribute('aria-hidden', 'true')
    track.addEventListener('click', (event) => {
      const rect = track.getBoundingClientRect()
      const percent = ((event.clientX - rect.left) / rect.width) * 100
      const nearest = revisions.reduce((best, revision) =>
        Math.abs(timePosition(revision.commit.authoredAt) - percent) < Math.abs(timePosition(best.commit.authoredAt) - percent) ? revision : best)
      select(nearest, true)
    })
    for (const [year, revision] of [...years].reverse()) {
      const button = el('button', 'timeline-year', String(year))
      button.setAttribute('aria-label', `Jump to changes in ${year}`)
      button.addEventListener('click', () => select(revision, true))
      yearLabels.append(button)
    }
    timeline.append(track, yearLabels)
  }

  function renderRevisions(): void {
    const scroll = list.scrollTop
    revisionButtons.clear()
    const rows = revisions.map((revision) => {
      const { commit, file } = revision
      const button = el('button', 'file-revision')
      const meta = el('span', 'file-revision-meta')
      meta.append(
        renderAuthorAvatar(commit.author, commit.avatar, { path: target.path, hash: commit.hash }),
        el('span', 'revision-author', commit.author),
        el('span', 'revision-date', Number.isFinite(commit.authoredAt) ? dateLabel.format(commit.authoredAt) : ''),
        el('span', 'mono', commit.shortHash)
      )
      const name = el('span', 'file-revision-path', file.from ? `${file.from} → ${file.path}` : file.path)
      name.prepend(el('span', `revision-status status-${file.status}`, file.status))
      button.append(meta, el('span', 'file-revision-subject', commit.subject), name)
      button.title = `${commit.subject}\n${file.path}`
      button.addEventListener('click', () => select(revision))
      revisionButtons.set(commit.hash, button)
      return button
    })
    list.replaceChildren(...rows)
    if (hasMore) {
      const more = el('button', 'button file-history-older', loaded >= 1000 ? 'Newest 1,000 revisions shown' : 'Load older revisions')
      more.disabled = loaded >= 1000
      more.addEventListener('click', () => void loadHistory(loaded + PAGE))
      list.append(more)
    }
    if (!rows.length) list.append(el('p', 'pending', 'No revisions found for this file.'))
    renderTimeline()
    const first = revisions.find(({ commit }) => commit.hash === selected) ?? revisions[0]
    if (first) select(first)
    list.scrollTop = scroll
  }

  async function loadHistory(limit: number): Promise<void> {
    if (loading) return
    loading = true
    const pending = el('p', 'pending', 'Loading file history…')
    list.append(pending)
    try {
      const result: FileHistoryLoad = await orca.plugin.request('file.history', { ...target, limit })
      if (!dialog.open) return
      if (!result.ok) throw new Error(result.message)
      revisions = result.revisions
      hasMore = result.hasMore
      loaded = limit
      renderRevisions()
    } catch (error) {
      if (dialog.open) list.append(el('p', 'error', (error as Error).message))
    } finally {
      pending.remove()
      loading = false
    }
  }

  async function loadBlame(): Promise<void> {
    blameLoaded = true
    blame.replaceChildren(el('p', 'pending', 'Loading blame…'))
    try {
      const result: FileBlameLoad = await orca.plugin.request('file.blame', target)
      if (!dialog.open) return
      if (!result.ok) throw new Error(result.message)
      const lines = result.lines.map((line, index) => {
        const row = el('div', 'blame-line')
        const author = el('button', 'blame-author', line.author)
        author.title = `${line.hash.slice(0, 7)} · ${line.subject}`
        author.setAttribute('aria-label', `Show commit by ${line.author}`)
        author.addEventListener('click', () => jump(line.hash))
        if (index && result.lines[index - 1].hash === line.hash) author.style.visibility = 'hidden'
        row.append(author, el('span', 'blame-number', String(line.line)), el('code', '', line.text))
        return row
      })
      blame.replaceChildren(...lines)
      if (!lines.length) blame.append(el('p', 'pending', 'This revision has no lines to annotate.'))
      if (result.truncated) blame.append(el('p', 'pending', 'Only the first part of the file is shown.'))
    } catch (error) {
      if (dialog.open) blame.replaceChildren(el('p', 'error', (error as Error).message))
    }
  }

  function show(next: Mode): void {
    mode = next
    timeline.hidden = split.hidden = openCommit.hidden = mode !== 'history'
    blame.hidden = mode !== 'blame'
    historyTab.setAttribute('aria-pressed', String(mode === 'history'))
    blameTab.setAttribute('aria-pressed', String(mode === 'blame'))
    if (mode === 'history' && !loaded) void loadHistory(PAGE)
    if (mode === 'blame' && !blameLoaded) void loadBlame()
  }

  openCommit.disabled = true
  openCommit.addEventListener('click', () => { if (selected) jump(selected) })
  historyTab.addEventListener('click', () => show('history'))
  blameTab.addEventListener('click', () => show('blame'))
  close.addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', () => {
    diff.dispose()
    dialog.remove()
  })
  document.body.append(dialog)
  dialog.showModal()
  show(initial)
}

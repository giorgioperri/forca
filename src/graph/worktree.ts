import { changedPaths, WORKTREE_REV } from '../target.ts'
import type { FileChange, RepoStatus, WorktreeChanges } from '../types.ts'
import { commitChanges, discardChanges, resolveConflict, stageChanges } from './actions.ts'
import { createColumnResize } from './column-resize.ts'
import { createDiffView } from './diffview.ts'
import { el, icon, ICONS } from './dom.ts'
import { createConflictView } from './merge-conflict.ts'

type Layer = 'unstaged' | 'staged'
type FileButton = (file: FileChange, pick: (button: HTMLButtonElement, event: MouseEvent) => void) => HTMLButtonElement

interface Options {
  path: string
  wide(): boolean
  renderFile: FileButton
  renderTree(files: FileChange[], makeFile: (file: FileChange) => HTMLElement): HTMLElement
  openDiff(file: FileChange, layer: Layer, opener: HTMLElement): void
}

export function createWorktreeView(options: Options) {
  const node = el('div', 'worktree-view')
  const lists = el('div', 'worktree-lists')
  lists.id = 'worktree-file-lists'
  const filterBar = el('div', 'changes-filter')
  const filter = el('input', 'input')
  filter.type = 'search'
  filter.placeholder = 'Filter'
  filter.autocomplete = 'off'
  filter.spellcheck = false
  filter.setAttribute('aria-label', 'Filter staged and unstaged files by name or path')
  filterBar.append(icon(ICONS.search), filter)
  lists.append(filterBar)
  const resizer = createColumnResize(node, lists, {
    key: 'forca.worktreeSidebarWidth', label: 'Resize Local Changes file lists', min: 172, max: 520, fraction: 0.6
  })
  const preview = el('div', 'worktree-preview')
  const placeholder = el('p', 'pending', 'Select a file to see its diff.')
  const diff = createDiffView({ embedded: true })
  const back = el('button', 'button conflict-back', 'Back to files')
  back.type = 'button'
  const conflict = createConflictView(options.path, () => status?.branch ?? null, (action) => run(() => resolveConflict(options.path, action)))
  conflict.node.hidden = true
  preview.append(back, placeholder, diff.node, conflict.node)

  const form = el('form', 'worktree-compose')
  const subject = el('input', 'input')
  subject.placeholder = 'Commit subject'
  subject.setAttribute('aria-label', 'Commit subject')
  subject.maxLength = 1000
  const description = el('textarea', 'input')
  description.placeholder = 'Description'
  description.setAttribute('aria-label', 'Commit description')
  description.maxLength = 16000
  description.rows = 2
  const footer = el('div', 'worktree-footer')
  const amend = el('input', '')
  amend.type = 'checkbox'
  const amendLabel = el('label', 'worktree-amend')
  amendLabel.append(amend, 'Amend')
  const commit = el('button', 'button primary', 'Commit')
  commit.type = 'submit'
  footer.append(amendLabel, commit)
  form.append(subject, description, footer)
  node.append(lists, resizer.divider, preview, form)

  let changes: WorktreeChanges | null = null
  let status: RepoStatus | null = null
  let layer: Layer = 'unstaged'
  let selected = new Set<string>()
  let primary: string | null = null
  let anchor: string | null = null
  let previewKey: string | null = null
  let initialSelection = true
  let optionHeld = false
  let working = false
  let amendPrefill: { subject: string; description: string } | null = null
  let revealConflict = false
  back.addEventListener('click', () => {
    revealConflict = false
    closePreview()
    if (primary) sections[layer].buttons.get(primary)?.focus()
  })

  function makeList(side: Layer, label: string, action: string) {
    const section = el('section', 'worktree-file-section')
    section.setAttribute('aria-label', label)
    const header = el('div', 'worktree-section-header')
    const title = el('h3', '', label)
    const button = el('button', 'button', action)
    button.type = 'button'
    const content = el('div', 'worktree-files')
    header.append(title, button)
    section.append(header, content)
    lists.append(section)
    button.addEventListener('click', (event) => void stage(side, event.altKey || optionHeld))
    return { title, button, content, buttons: new Map<string, HTMLButtonElement>(), signature: '' }
  }
  const sections = { unstaged: makeList('unstaged', 'Unstaged', 'Stage'), staged: makeList('staged', 'Staged', 'Unstage') }
  const files = (side: Layer) => changes?.[side].files ?? []
  const selection = () => files(layer).filter((file) => selected.has(file.path))

  function syncControls(): void {
    for (const side of ['unstaged', 'staged'] as const) {
      const button = sections[side].button
      const label = side === 'unstaged' ? 'Stage' : 'Unstage'
      button.textContent = optionHeld ? `${label} All` : label
      const blockedByConflict = side === 'unstaged' && (optionHeld ? Boolean(status?.conflicts) : selection().some((file) => file.status === 'U'))
      button.disabled = working || blockedByConflict || (optionHeld ? !files(side).length : layer !== side || selected.size === 0)
    }
    amend.disabled = working || !changes?.head
    const canPush = Boolean(status?.branch && status.remotes.length)
    commit.textContent = optionHeld ? 'Commit and Push' : 'Commit'
    commit.disabled = working || !status || Boolean(status.conflicts || status.operation) ||
      !subject.value.trim() || (!files('staged').length && !amend.checked) || (optionHeld && !canPush)
    commit.title = status?.operation || status?.conflicts ? 'Finish the Git operation or resolve conflicts first' : ''
  }

  function syncSelection(): void {
    for (const side of ['unstaged', 'staged'] as const) {
      for (const [path, item] of sections[side].buttons) {
        item.setAttribute('aria-pressed', String(layer === side && selected.has(path)))
      }
    }
    syncControls()
  }

  function closeDiff(): void {
    diff.close()
    previewKey = null
    placeholder.hidden = false
  }

  function closePreview(): void {
    closeDiff()
    conflict.hide()
    node.classList.remove('show-conflict')
  }

  function syncDiff(refresh = false): void {
    const file = files(layer).find((entry) => entry.path === primary)
    if (file?.status === 'U' && (options.wide() || revealConflict)) {
      closeDiff()
      placeholder.hidden = true
      node.classList.add('show-conflict')
      conflict.show(file.path, refresh)
      return
    }
    conflict.hide()
    node.classList.remove('show-conflict')
    if (!options.wide() || !file) {
      closeDiff()
      return
    }
    const key = JSON.stringify([layer, file.path, file.from])
    if (previewKey === key) {
      if (refresh) diff.refreshWorktree(options.path)
      return
    }
    previewKey = key
    placeholder.hidden = true
    diff.open({ path: options.path, rev: WORKTREE_REV, layer, file: file.path, ...(file.from ? { from: file.from } : {}) })
  }

  function pick(side: Layer, file: FileChange, button: HTMLButtonElement, event: MouseEvent): void {
    const sameList = layer === side
    layer = side
    const toggle = event.metaKey || event.ctrlKey
    const ordered = [...sections[side].buttons.keys()]
    const from = anchor === null ? -1 : ordered.indexOf(anchor)
    const to = ordered.indexOf(file.path)
    if (sameList && event.shiftKey && from >= 0) {
      selected = new Set(ordered.slice(Math.min(from, to), Math.max(from, to) + 1))
    } else {
      if (!sameList || !toggle) selected.clear()
      if (toggle && selected.has(file.path)) selected.delete(file.path)
      else selected.add(file.path)
      anchor = file.path
    }
    primary = selected.has(file.path) ? file.path : selected.values().next().value ?? null
    revealConflict = file.status === 'U' && primary === file.path
    syncSelection()
    if (file.status !== 'U' && !options.wide() && !event.shiftKey && !toggle) options.openDiff(file, side, button)
    else syncDiff()
  }

  function renderLists(): void {
    if (!changes) return
    const query = filter.value.trim().toLowerCase()
    const focused = document.activeElement
    for (const side of ['unstaged', 'staged'] as const) {
      const section = sections[side]
      const { files, truncated } = changes[side]
      const matches = query
        ? files.filter((file) => file.path.toLowerCase().includes(query) || file.from?.toLowerCase().includes(query))
        : files
      const label = side === 'staged' ? 'Staged' : 'Unstaged'
      const total = `${files.length}${truncated ? '+' : ''}`
      section.title.textContent = `${label} (${query ? `${matches.length} of ` : ''}${total})`
      const empty = query && files.length ? truncated ? 'No matches in the loaded files.' : 'No matching files.' : 'No file changes.'
      const signature = JSON.stringify([matches, empty])
      if (signature === section.signature) continue
      section.signature = signature
      const previous = [...section.buttons].find(([, item]) => item === focused)?.[0]
      section.buttons.clear()
      const content = matches.length ? options.renderTree(matches, (file) => {
        const button = options.renderFile(file, (opener, event) => pick(side, file, opener, event))
        section.buttons.set(file.path, button)
        return button
      }) : el('p', 'pending', empty)
      if (!matches.length) content.setAttribute('role', 'status')
      section.content.replaceChildren(content)
      if (previous) (section.buttons.get(previous) ?? filter).focus({ preventScroll: true })
    }
    selected = new Set([...selected].filter((path) => sections[layer].buttons.has(path)))
    if (primary && !selected.has(primary)) primary = selected.values().next().value ?? null
    if (anchor && !sections[layer].buttons.has(anchor)) anchor = null
  }

  function update(next: WorktreeChanges, nextStatus: RepoStatus | null): void {
    const wasConflict = files(layer).some((file) => file.path === primary && file.status === 'U')
    changes = next
    status = nextStatus
    renderLists()
    if (!primary && wasConflict) {
      const nextConflict = files('unstaged').find((file) => file.status === 'U' && sections.unstaged.buttons.has(file.path))
      if (nextConflict) {
        layer = 'unstaged'
        primary = nextConflict.path
        selected.add(primary)
        anchor = primary
      }
    }
    if (!primary && initialSelection) {
      if (sections[layer].buttons.size === 0) layer = layer === 'unstaged' ? 'staged' : 'unstaged'
      primary = sections[layer].buttons.keys().next().value ?? null
      if (primary) {
        selected.add(primary)
        initialSelection = false
      }
      anchor = primary
    }
    if (!next.head) amend.checked = false
    syncSelection()
    syncDiff(true)
  }

  function applyFilter(): void {
    const previous = primary
    renderLists()
    syncSelection()
    if (primary !== previous) syncDiff()
  }

  filter.addEventListener('input', applyFilter)
  filter.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing || !filter.value) return
    event.preventDefault()
    filter.value = ''
    applyFilter()
  })

  async function run(action: () => Promise<boolean>): Promise<boolean> {
    if (working) return false
    working = true
    syncControls()
    try {
      return await action()
    } finally {
      working = false
      syncControls()
    }
  }

  async function stage(side: Layer, all: boolean): Promise<void> {
    if (side === 'unstaged' && (all ? status?.conflicts : selection().some((file) => file.status === 'U'))) return
    const paths = all ? undefined : layer === side ? changedPaths(selection()) : []
    if (paths?.length === 0 || !files(side).length) return
    await run(() => stageChanges(side === 'staged' ? 'unstageFiles' : 'stageFiles', paths))
  }

  function discard(): void {
    const selectedFiles = selection()
    if (!changes || selectedFiles.length === 0 || selectedFiles.some((file) => file.status === 'U')) return
    const staged = layer === 'staged'
    const action = {
      kind: 'discardFiles' as const,
      head: changes.head,
      staged,
      paths: changedPaths(selectedFiles.filter((file) => !file.untracked)),
      untracked: selectedFiles.filter((file) => file.untracked).map((file) => file.path)
    }
    void run(() => discardChanges(action, selectedFiles.map((file) => file.path)))
  }

  function setOption(held: boolean): void {
    if (held === optionHeld) return
    optionHeld = held
    syncControls()
  }

  function keydown(event: KeyboardEvent): void {
    if (!node.isConnected || event.defaultPrevented || document.activeElement?.closest('[aria-modal="true"]')) return
    setOption(event.altKey)
    if (!event.metaKey || (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]'))) return
    const key = event.key.toLowerCase()
    if (key === 'a' && !event.shiftKey) {
      event.preventDefault()
      selected = new Set(sections[layer].buttons.keys())
      primary ??= selected.values().next().value ?? null
      syncSelection()
      syncDiff()
    } else if (key === 's' && !event.shiftKey) {
      event.preventDefault()
      if (!event.repeat) void stage(layer, event.altKey)
    } else if (key === 'd' && event.shiftKey) {
      event.preventDefault()
      if (!event.repeat) discard()
    }
  }

  form.addEventListener('input', syncControls)
  commit.addEventListener('click', (event) => {
    if (event.altKey) setOption(true)
  })
  amend.addEventListener('change', () => {
    if (amend.checked && changes && !subject.value && !description.value) {
      const [first, ...rest] = changes.headMessage.split(/\r?\n/)
      subject.value = first
      description.value = rest.join('\n').trim()
      amendPrefill = { subject: subject.value, description: description.value }
    } else if (!amend.checked && amendPrefill) {
      if (subject.value === amendPrefill.subject) subject.value = ''
      if (description.value === amendPrefill.description) description.value = ''
      amendPrefill = null
    }
    syncControls()
  })
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (commit.disabled || !changes || !status) return
    const draft = { subject: subject.value, description: description.value }
    const action = { kind: 'commitChanges' as const, head: changes.head, branch: status.branch, amend: amend.checked, ...draft }
    if (await run(() => commitChanges(action, optionHeld))) {
      if (draft.subject === subject.value) subject.value = ''
      if (draft.description === description.value) description.value = ''
      amend.checked = false
      amendPrefill = null
      syncControls()
    }
  })

  syncControls()
  return {
    node, update, keydown, setOption, syncDiff, closePreview, dispose: resizer.dispose,
    selectConflict() {
      const file = files('unstaged').find((entry) => entry.status === 'U')
      if (!file) return
      if (!sections.unstaged.buttons.has(file.path)) {
        filter.value = ''
        renderLists()
      }
      layer = 'unstaged'
      primary = anchor = file.path
      selected = new Set([file.path])
      revealConflict = true
      syncSelection()
      syncDiff()
      sections.unstaged.buttons.get(file.path)?.scrollIntoView({ block: 'nearest' })
    }
  }
}

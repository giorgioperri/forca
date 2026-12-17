import { hasConflictMarkers, splitConflictText, type ConflictPart } from '../conflict-text.ts'
import type { ConflictLoad, FileConflict, GitAction } from '../types.ts'
import { openExternalMerge } from './actions.ts'
import { el, icon, ICONS } from './dom.ts'
import { orca } from './frame.ts'

type Resolution = Extract<GitAction, { kind: 'resolveConflict' }>
type Side = 'theirs' | 'ours'
const SIDES: Side[] = ['theirs', 'ours']
const button = (label: string, run: () => void, primary = false) => {
  const node = el('button', primary ? 'button primary' : 'button', label)
  node.type = 'button'
  node.addEventListener('click', run)
  return node
}

function warning(label: string): HTMLElement {
  const node = el('div', 'conflict-heading', label)
  node.prepend(icon(ICONS.warning))
  return node
}

export function createConflictView(path: string, currentBranch: () => string | null, resolve: (action: Resolution) => Promise<boolean>) {
  const node = el('div', 'conflict-preview')
  let current: string | null = null
  let token: string | null = null
  let sequence = 0
  let editor: HTMLDialogElement | null = null

  function closeEditor(): void {
    if (!editor) return
    editor.close()
    editor.remove()
    editor = null
  }

  function show(file: string, refresh = false): void {
    if (current === file && (!refresh || editor)) return
    if (current !== file) {
      closeEditor()
      token = null
    }
    current = file
    const mine = ++sequence
    node.hidden = false
    if (!refresh) node.replaceChildren(warning('Loading conflict…'))
    void (async () => {
      let result: ConflictLoad
      try {
        result = await orca.plugin.request('file.conflict', { path, file })
      } catch (error) {
        result = { ok: false, message: (error as Error).message }
      }
      if (mine !== sequence) return
      if (!result.ok) {
        token = null
        node.replaceChildren(warning('Merge Conflict'), el('p', '', result.message), button('Merge in External Tool', () => openExternalMerge(path)))
        return
      }
      if (token === result.conflict.token) return
      token = result.conflict.token
      render(result.conflict)
    })()
  }

  function render(conflict: FileConflict): void {
    const parts = conflict.text === null ? [] : splitConflictText(conflict.text, conflict.markerSize)
    const first = parts.find((part): part is Extract<ConflictPart, { ours: string }> => 'ours' in part)
    const labels = { theirs: first?.incomingLabel || 'Incoming', ours: currentBranch() ?? 'Current' }
    const resolveWith = (choice: Resolution['choice'], text?: string) => resolve({
      kind: 'resolveConflict', file: conflict.file, token: conflict.token, choice, ...(text === undefined ? {} : { text })
    })
    const heading = warning('Merge Conflict')
    const note = el('p', '', conflict.embedded
      ? 'Choose one side for the whole file, or merge the changes manually.'
      : 'This conflict needs an external merge tool.')
    const title = el('div', 'conflict-path', conflict.file)
    title.title = conflict.file
    const cards = el('div', 'conflict-sides')
    const checks = new Map<Side, HTMLInputElement>()
    for (const side of SIDES) {
      const card = el('label', 'conflict-side')
      const check = el('input', '')
      check.type = 'checkbox'
      check.checked = true
      check.disabled = !conflict.embedded
      checks.set(side, check)
      const meta = el('span', 'conflict-side-meta')
      meta.append(el('strong', '', labels[side]), el('small', '', conflict[side] ? (conflict.base ? 'Modified' : 'Added') : 'Deleted'))
      card.append(check, meta)
      cards.append(card)
    }

    const merge = button('Merge in Forca', () => {
      const selected = SIDES.filter((side) => checks.get(side)!.checked)
      if (selected.length === 2) {
        if (conflict.text !== null) {
          closeEditor()
          editor = showMergeEditor(conflict, parts, labels, (text) => resolveWith('text', text), closeEditor)
        }
        return
      }
      if (selected.length === 1) {
        merge.disabled = true
        void resolveWith(selected[0]).finally(() => {
          if (current !== conflict.file) return
          sync()
          show(conflict.file, true)
        })
      }
    }, true)
    const sync = () => {
      const selected = SIDES.filter((side) => checks.get(side)!.checked)
      merge.disabled = !conflict.embedded || selected.length === 0 || (selected.length === 2 && conflict.text === null)
      merge.textContent = selected.length === 1 ? `Resolve with ${labels[selected[0]]}` : 'Merge in Forca'
      if (conflict.embedded && conflict.text === null && selected.length !== 1) {
        note.textContent = 'Choose one side for this file, or open it in an external merge tool.'
      } else if (conflict.embedded) {
        note.textContent = 'Choose one side for the whole file, or merge the changes manually.'
      }
    }
    for (const check of checks.values()) check.addEventListener('change', sync)
    sync()
    const controls = el('div', 'conflict-actions')
    controls.append(merge, button('Merge in External Tool', () => openExternalMerge(path)))
    node.replaceChildren(title, heading, note, cards, controls)
  }

  return {
    node,
    show,
    hide() {
      if (current === null) return
      current = null
      token = null
      sequence++
      node.hidden = true
      node.replaceChildren()
      closeEditor()
    }
  }
}

function showMergeEditor(
  conflict: FileConflict,
  parts: ConflictPart[],
  labels: Record<Side, string>,
  save: (text: string) => Promise<boolean>,
  close: () => void
): HTMLDialogElement {
  const dialog = el('dialog', 'merge-dialog')
  dialog.setAttribute('aria-label', `Merge ${conflict.file}`)
  const header = el('div', 'merge-header')
  const title = el('strong', '', `Merge ${conflict.file}`)
  const progress = el('span', 'merge-progress')
  progress.setAttribute('role', 'status')
  const panes = el('div', 'merge-panes')
  const result = el('textarea', 'merge-result')
  result.setAttribute('aria-label', 'Merged result')
  result.spellcheck = false
  result.wrap = 'off'
  const resultLabel = el('label', 'merge-result-label', 'Merged result · editable')
  resultLabel.append(result)
  const footer = el('div', 'merge-footer')
  const message = el('span', 'merge-note')
  const conflicts = parts.filter((part): part is Extract<ConflictPart, { ours: string }> => 'ours' in part)
  const picks = conflicts.map(() => new Set<Side>())
  const blocks: Map<Side, HTMLElement[]> = new Map()
  const allChecks = new Map<Side, HTMLInputElement>()
  const checks = new Map<Side, HTMLInputElement[]>()
  let focused = 0
  let manual = false
  let saving = false
  const previous = button('Previous', () => focus(focused - 1))
  const next = button('Next', () => focus(focused + 1))
  header.append(title, progress, previous, next)

  for (const side of SIDES) {
    const pane = el('section', 'merge-pane')
    pane.setAttribute('aria-label', side === 'ours' ? 'Current changes' : 'Incoming changes')
    const paneHead = el('label', 'merge-pane-header')
    const all = el('input', '')
    all.type = 'checkbox'
    all.setAttribute('aria-label', `Select all ${labels[side]} changes`)
    allChecks.set(side, all)
    paneHead.append(all, icon(ICONS.branch), el('strong', '', labels[side]))
    const scroll = el('div', 'merge-source')
    let index = 0
    const chunks: HTMLElement[] = []
    const inputs: HTMLInputElement[] = []
    for (const part of parts) {
      if ('text' in part) {
        scroll.append(el('pre', 'merge-context', part.text))
        continue
      }
      const i = index++
      const chunk = el('label', `merge-chunk ${side}`)
      const line = el('span', 'merge-chunk-header')
      const input = el('input', '')
      input.type = 'checkbox'
      line.append(input, `Use ${side === 'ours' ? 'current' : 'incoming'} change ${i + 1}`)
      chunk.append(line, el('pre', '', part[side] || '(empty)'))
      input.addEventListener('change', () => {
        if (input.checked) picks[i].add(side)
        else picks[i].delete(side)
        focused = i
        regenerate()
      })
      scroll.append(chunk)
      chunks.push(chunk)
      inputs.push(input)
    }
    if (!conflicts.length) scroll.replaceChildren(el('p', '', 'No conflict markers remain in the working file. Review its text below.'))
    blocks.set(side, chunks)
    checks.set(side, inputs)
    all.addEventListener('change', () => {
      for (const pick of picks) {
        if (all.checked) pick.add(side)
        else pick.delete(side)
      }
      regenerate()
    })
    pane.append(paneHead, scroll)
    panes.append(pane)
  }

  function generated(): string {
    let index = 0
    return parts.map((part) => {
      if ('text' in part) return part.text
      const chosen = picks[index++]
      return chosen.size ? SIDES.filter((side) => chosen.has(side)).map((side) => part[side]).join('') : part.original
    }).join('')
  }

  const useSelections = button('Use selected changes', () => {
    manual = false
    regenerate()
  })
  const confirm = button('Resolve', () => {
    if (confirm.disabled) return
    saving = true
    sync()
    const source = conflict.text ?? ''
    const crlf = source.includes('\r\n') && !/(?<!\r)\n/.test(source)
    const text = manual ? (crlf ? result.value.replace(/\n/g, '\r\n') : result.value) : generated()
    void save(text).then((ok) => {
      if (ok) {
        if (dialog.open) close()
      }
      else {
        saving = false
        sync()
      }
    })
  }, true)

  function sync(): void {
    const count = picks.filter((pick) => pick.size).length
    progress.textContent = `${count}/${picks.length} selected`
    previous.disabled = focused <= 0
    next.disabled = focused >= picks.length - 1
    const unresolved = hasConflictMarkers(result.value, conflict.markerSize)
    const tooLarge = new TextEncoder().encode(JSON.stringify(result.value)).byteLength > 48 * 1024
    confirm.disabled = saving || unresolved || tooLarge
    result.readOnly = saving
    useSelections.hidden = !manual
    message.textContent = tooLarge ? 'Merge result is too large.' : unresolved ? 'Choose sides or remove every conflict marker.' : saving ? 'Staging the resolution…' : ''
    for (const side of SIDES) {
      const all = allChecks.get(side)!
      const count = picks.filter((pick) => pick.has(side)).length
      all.checked = count > 0 && count === picks.length
      all.indeterminate = count > 0 && count < picks.length
      all.disabled = !picks.length || manual || saving
      checks.get(side)!.forEach((check, i) => {
        check.checked = picks[i].has(side)
        check.disabled = manual || saving
        blocks.get(side)![i].classList.toggle('active', i === focused)
        blocks.get(side)![i].classList.toggle('picked', check.checked)
      })
    }
  }

  function regenerate(): void {
    result.value = generated()
    sync()
  }
  function focus(index: number): void {
    focused = index
    for (const side of SIDES) blocks.get(side)![index]?.scrollIntoView({ block: 'nearest' })
    sync()
  }

  result.addEventListener('input', () => { manual = true; sync() })
  footer.append(message, useSelections, button('Cancel', close), confirm)
  dialog.append(header, panes, resultLabel, footer)
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); if (!saving) close() })
  document.body.append(dialog)
  dialog.showModal()
  regenerate()
  return dialog
}

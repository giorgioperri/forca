import type { FileChange, FileContentLoad, FileLfsLoad } from '../types.ts'
import { copy, desktopAction, fileManagerName, restoreFile } from './actions.ts'
import { openFileHistory, type HistoricalFile } from './file-history.ts'
import { orca } from './frame.ts'
import { openDialog, openMenu, toast, type MenuEntry } from './overlay.ts'

async function saveRevision(target: HistoricalFile): Promise<void> {
  if (!orca.files) return
  try {
    const result: FileContentLoad = await orca.plugin.request('file.content', target)
    if (!result.ok) throw new Error(result.message)
    const bytes = Uint8Array.from(atob(result.base64), (character) => character.charCodeAt(0))
    // Orca's native chooser needs a fresh click after the worker has supplied the bytes.
    if (!await openDialog({ title: 'Save file revision', text: `Save ${result.name} from ${target.rev.slice(0, 7)}.`, confirm: 'Choose location…' })) return
    await orca.files.saveAs({ suggestedName: result.name, mimeType: 'application/octet-stream', data: bytes.buffer })
  } catch (error) {
    toast({ tone: 'error', title: 'Could not save file', detail: (error as Error).message })
  }
}

async function lfsInfo(target: HistoricalFile): Promise<void> {
  try {
    const result: FileLfsLoad = await orca.plugin.request('file.lfs', target)
    if (!result.ok) throw new Error(result.message)
    const { pointer } = result
    if (!pointer) {
      toast({ tone: 'info', title: 'This revision is not stored in Git LFS' })
      return
    }
    if (await openDialog({
      title: 'Git LFS Pointer',
      text: `${target.file} · ${pointer.size.toLocaleString()} bytes`,
      confirm: 'Copy Object ID',
      preview: () => `sha256:${pointer.oid}`
    })) await copy(pointer.oid, 'LFS object ID')
  } catch (error) {
    toast({ tone: 'error', title: 'Could not read LFS information', detail: (error as Error).message })
  }
}

interface Options {
  path: string
  rev: string
  file: FileChange
  showCommit(hash: string): void
  inTree(): void
}

export function bindFileMenu(button: HTMLButtonElement, { path, rev, file, showCommit, inTree }: Options): void {
  button.setAttribute('aria-haspopup', 'menu')
  const target = { path, rev: file.rev ?? rev, file: file.path }
  const absolute = /^[A-Za-z]:|^\\\\/.test(path)
    ? `${path.replace(/[\\/]$/, '')}\\${file.path.replace(/\//g, '\\')}`
    : `${path.replace(/\/$/, '')}/${file.path}`
  const entries: MenuEntry[] = [
    { heading: file.path },
    { label: 'Open', run: () => void desktopAction(path, { kind: 'open', file: file.path }) },
    { label: 'Open With…', disabled: fileManagerName === 'Files', run: () => void desktopAction(path, { kind: 'openWith', file: file.path }) },
    { label: 'External Diff', run: () => void desktopAction(path, { kind: 'externalDiff', target: {
      rev: target.rev, file: file.path, ...(file.from ? { from: file.from } : {})
    } }) },
    { label: `Show in ${fileManagerName}`, run: () => void desktopAction(path, { kind: 'reveal', file: file.path }) },
    'separator',
    {
      label: 'Reset File to This Revision…', danger: true,
      disabled: file.status === 'D' && 'This revision deletes the file',
      run: () => void restoreFile(path, target.rev, file.path)
    },
    'separator',
    { label: 'Blame / Timeline…', run: () => openFileHistory(target, 'blame', showCommit) },
    { label: 'History…', run: () => openFileHistory(target, 'history', showCommit) },
    'separator',
    { label: 'Save As…', disabled: !orca.files, run: () => void saveRevision(target) },
    { label: 'Show in File Tree', run: inTree },
    { label: 'Git LFS Info…', run: () => void lfsInfo(target) },
    'separator',
    { label: 'Copy Path', run: () => void copy(absolute, 'path') }
  ]
  function open(x: number, y: number): void {
    openMenu(entries, { x, y }, { returnFocus: button, onClose: () => button.classList.remove('file-menu-target') })
    button.classList.add('file-menu-target')
  }
  button.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    open(event.clientX, event.clientY)
  })
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
    event.preventDefault()
    const box = button.getBoundingClientRect()
    open(box.left, box.bottom)
  })
}

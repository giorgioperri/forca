import { createHash } from 'node:crypto'
import { lstat, mkdtemp, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { git, gitRoot } from './git.ts'
import type { FileConflict } from './types.ts'

const MAX_TEXT = 42 * 1024
const literal = (file: string) => `:(top,literal)${file}`

export async function inspectConflict(cwd: string, file: string, signal?: AbortSignal): Promise<{ conflict: FileConflict; path: string; mode: number }> {
  const root = await gitRoot(cwd, signal)
  const [index, attribute] = await Promise.all([
    git(cwd, ['ls-files', '--full-name', '--unmerged', '-z', '--', literal(file)], signal),
    git(root, ['check-attr', '-z', 'conflict-marker-size', '--', file], signal)
  ])
  const stages = index.split('\0').flatMap((line) => {
    const row = /^(\d{6}) ([a-f0-9]{40,64}) ([123])\t(.*)$/s.exec(line)
    return row?.[4] === file ? [{ mode: row[1], hash: row[2], stage: Number(row[3]) }] : []
  })
  if (!stages.length) throw new Error('This file is no longer conflicted.')
  const wanted = file.split('/')
  const basename = wanted.pop()!
  let parent = root
  for (const part of wanted) {
    parent = join(parent, part)
    try {
      const info = await lstat(parent)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Resolve this path in an external merge tool.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const path = join(parent, basename)
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  const ours = stages.find((stage) => stage.stage === 2)?.mode ?? null
  const theirs = stages.find((stage) => stage.stage === 3)?.mode ?? null
  const regular = (mode: string | null) => mode === '100644' || mode === '100755'
  const bytes = stat?.isFile() && stat.size <= MAX_TEXT ? await readFile(path) : null
  let text: string | null = null
  if (bytes && regular(ours) && regular(theirs) && !bytes.includes(0)) {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      // Binary or another encoding: whole-file choices are still available.
    }
  }
  const marker = Number(attribute.split('\0')[2])
  const markerSize = Number.isInteger(marker) && marker > 0 && marker <= 256 ? marker : 7
  const digest = createHash('sha256').update(JSON.stringify([stages, stat?.mode, stat?.ino, stat?.size, stat?.mtimeMs, stat?.ctimeMs]))
  if (bytes) digest.update(bytes)
  if (stat?.isSymbolicLink()) digest.update(await readlink(path))
  return {
    path, mode: stat?.mode ?? 0o644,
    conflict: {
      file, token: digest.digest('hex'), base: stages.some(({ stage }) => stage === 1), ours, theirs, text, markerSize,
      embedded: !stat?.isDirectory() && !stages.some(({ mode }) => mode === '160000')
    }
  }
}

export async function writeConflictResolution(path: string, mode: number, text: string): Promise<void> {
  const temporary = await mkdtemp(join(dirname(path), '.forca-merge-'))
  try {
    const file = join(temporary, 'result')
    await writeFile(file, text, { mode: mode & 0o777 })
    await rename(file, path)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

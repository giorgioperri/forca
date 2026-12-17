import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildArgs } from './actions.ts'
import { hasConflictMarkers, splitConflictText } from './conflict-text.ts'
import { git, readWorktreeLayers } from './git.ts'
import { inspectConflict, writeConflictResolution } from './merge-conflicts.ts'

test('diff3 and custom-size conflict markers preserve context and line endings', () => {
  const text = 'before\r\n<<<< HEAD\r\nours\r\n|||| base\r\noriginal\r\n====\r\ntheirs\r\n>>>> incoming\r\nlast'
  const parts = splitConflictText(text, 4)
  assert.deepEqual(parts, [
    { text: 'before\r\n' },
    { ours: 'ours\r\n', theirs: 'theirs\r\n', original: text.slice(8, -4), incomingLabel: 'incoming' },
    { text: 'last' }
  ])
  assert.ok(hasConflictMarkers(text, 4))
  assert.ok(!hasConflictMarkers('Title\n====\nbody\n', 4))
})

test('real Git conflicts appear once, and resolutions can mix text and choose a deleted side', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forca-resolve-'))
  const run = (...args: string[]) => git(root, args)
  const textPath = join(root, 'file[1].txt')
  const deletedPath = join(root, 'removed.txt')
  try {
    await run('init', '-qb', 'main')
    await run('config', 'user.name', 'Fixture')
    await run('config', 'user.email', 'fixture@example.invalid')
    await writeFile(join(root, '.gitattributes'), '*.txt conflict-marker-size=4\n')
    await writeFile(textPath, 'base\n')
    await writeFile(deletedPath, 'base\n')
    await run('add', '.')
    await run('commit', '-qm', 'base')
    await run('switch', '-qc', 'incoming')
    await writeFile(textPath, 'incoming\n')
    await run('rm', 'removed.txt')
    await run('commit', '-qam', 'incoming')
    await run('switch', '-q', 'main')
    await writeFile(textPath, 'current\n')
    await writeFile(deletedPath, 'keep this\n')
    await run('commit', '-qam', 'current')
    await assert.rejects(run('merge', '--no-edit', 'incoming'))
    const layers = await readWorktreeLayers(root)
    assert.deepEqual(layers.staged, [])
    assert.deepEqual(layers.unstaged.map((file) => [file.path, file.status]).sort(), [['file[1].txt', 'U'], ['removed.txt', 'U']])

    const snapshot = await inspectConflict(root, 'file[1].txt')
    assert.equal(snapshot.conflict.markerSize, 4)
    const parts = splitConflictText(snapshot.conflict.text!, 4)
    assert.equal(parts.length, 1)
    assert.ok('ours' in parts[0])
    assert.equal((parts[0] as { ours: string }).ours, 'current\n')
    const mixed = 'incoming\ncurrent\n'
    await writeConflictResolution(snapshot.path, snapshot.mode, mixed)
    assert.notEqual((await inspectConflict(root, 'file[1].txt')).conflict.token, snapshot.conflict.token)
    const custom = buildArgs({ kind: 'resolveConflict', file: 'file[1].txt', token: snapshot.conflict.token, choice: 'text', text: mixed }, { remotes: [] })
    assert.ok(custom.ok)
    await run(...custom.args)
    assert.equal(await readFile(textPath, 'utf8'), mixed)

    const { conflict } = await inspectConflict(root, 'removed.txt')
    assert.equal(conflict.theirs, null)
    const deletion = buildArgs({ kind: 'resolveConflict', file: conflict.file, token: conflict.token, choice: 'theirs' }, {
      remotes: [], conflictSideMissing: true
    })
    assert.ok(deletion.ok)
    await run(...deletion.args)
    assert.equal(await run('ls-files', '-u'), '')
    await run('commit', '--no-edit')
    assert.deepEqual((await run('status', '--short')).trim(), '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

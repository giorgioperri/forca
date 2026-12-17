import assert from 'node:assert/strict'
import { test } from 'node:test'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parsePatch } from './diff.ts'
import { buildArgs } from './actions.ts'
import { git, parseDiffTree, parseRefList, parseStatus, publishedAuthorCommit, readBranchUpstream, readCommitAuthorEmail, readCommitDetails, readCommits, readFileBlame, readFileDiff, readFileHistory, readFileVersion, readGitHubRepositories, readLfsPointer, readRefList, readRefTargets, readRemoteRenameTip, readStashes, readUntrackedOfStash, readWorktreeChanges, searchCommits, stashAt } from './git.ts'
import type { GitAction } from './types.ts'

const Z = '0000000000000000000000000000000000000000'
const raw = (status: string) => `:100644 100644 ${Z} ${Z} ${status}`

test('renaming an upstream preserves both tips and refuses stale or occupied remote refs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forca-remote-rename-'))
  const remote = join(dir, 'remote.git')
  const run = (...args: string[]) => git(dir, args)
  const commit = (message: string) => run('-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', message, '--allow-empty')
  const remoteTip = async (branch: string) => (await git(remote, ['rev-parse', '--verify', `refs/heads/${branch}`])).trim()
  try {
    await run('init', '-qb', 'local-old')
    await run('init', '-q', '--bare', '--initial-branch=main', remote)
    await run('remote', 'add', 'origin', remote)
    await commit('published')
    await run('push', '--set-upstream', 'origin', 'HEAD:refs/heads/remote-old')
    const published = await remoteTip('remote-old')
    assert.deepEqual(await readBranchUpstream(dir, 'local-old'), { remote: 'origin', branch: 'remote-old' })
    await commit('local only')
    const local = (await run('rev-parse', 'HEAD')).trim()
    await run('branch', '-m', 'local-old', 'new')
    const action = { kind: 'renameRemoteBranch', remote: 'origin', from: 'remote-old', to: 'new' } as const
    const remoteRenameTip = await readRemoteRenameTip(dir, action)
    assert.equal(remoteRenameTip, published)
    const built = buildArgs(action, { remotes: ['origin'], remoteRenameTip })
    assert.ok(built.ok && built.after)

    await run('push', 'origin', 'HEAD:refs/heads/remote-old')
    await assert.rejects(run(...built.args), /stale info/)
    assert.equal(await remoteTip('remote-old'), local)
    await assert.rejects(remoteTip('new'))

    await run('push', 'origin', `+${published}:refs/heads/remote-old`, 'HEAD:refs/heads/new')
    await assert.rejects(run(...built.args), /stale info/)
    assert.equal(await remoteTip('remote-old'), published)
    assert.equal(await remoteTip('new'), local)

    await run('push', 'origin', ':refs/heads/new')
    await run(...built.args)
    await run(...built.after)
    await assert.rejects(remoteTip('remote-old'))
    assert.equal(await remoteTip('new'), published)
    assert.equal((await run('rev-parse', 'HEAD')).trim(), local)
    assert.deepEqual(await readBranchUpstream(dir, 'new'), { remote: 'origin', branch: 'new' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pairs raw records with numstat, including renames and binaries', () => {
  const out = [
    raw('A'), 'added.txt',
    raw('M'), 'bin.dat',
    raw('R087'), 'old.txt', 'new.txt',
    '1\t0\tadded.txt',
    '-\t-\tbin.dat',
    '1\t0\t', 'old.txt', 'new.txt',
    ''
  ].join('\0')
  assert.deepEqual(parseDiffTree(out), [
    { status: 'A', path: 'added.txt', added: 1, deleted: 0 },
    { status: 'M', path: 'bin.dat', added: null, deleted: null },
    { status: 'R', from: 'old.txt', path: 'new.txt', added: 1, deleted: 0 }
  ])
})

test('keeps paths with tabs and spaces whole', () => {
  const out = [raw('D'), 'dir with space/a\tb.txt', '0\t3\tdir with space/a\tb.txt', ''].join('\0')
  assert.deepEqual(parseDiffTree(out), [{ status: 'D', path: 'dir with space/a\tb.txt', added: 0, deleted: 3 }])
})

test('an empty diff has no files', () => {
  assert.deepEqual(parseDiffTree(''), [])
})

test('status counts staged, unstaged, untracked and conflicted paths', () => {
  const Z = '0000000000000000000000000000000000000000'
  const out = [
    '# branch.oid abc', '# branch.head feat', '# branch.upstream origin/feat', '# branch.ab +2 -3',
    `1 M. N... 100644 100644 100644 ${Z} ${Z} staged.txt`,
    `1 .M N... 100644 100644 100644 ${Z} ${Z} unstaged.txt`,
    `1 MM N... 100644 100644 100644 ${Z} ${Z} both.txt`,
    `2 R. N... 100644 100644 100644 ${Z} ${Z} R100 new.txt`, 'old.txt',
    `u UU N... 100644 100644 100644 100644 ${Z} ${Z} ${Z} conflict.txt`,
    '? untracked.txt',
    ''
  ].join('\0')
  assert.deepEqual(parseStatus(out), {
    branch: 'feat', head: 'abc', upstream: 'origin/feat', ahead: 2, behind: 3,
    staged: 3, unstaged: 2, untracked: 1, conflicts: 1
  })
  const detached = parseStatus(['# branch.oid abc', '# branch.head (detached)', ''].join('\0'))
  assert.equal(detached.branch, null)
  assert.equal(detached.upstream, null)
})

test('worktree changes separate the index from unstaged and untracked files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-wt-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await writeFile(join(dir, 'kept.txt'), 'a\nb\n')
    await writeFile(join(dir, 'gone.txt'), 'x\n')
    await writeFile(join(dir, '.gitignore'), 'ignored.txt\n')
    await run('add', '.')
    await run('commit', '-q', '-m', 'init')
    await writeFile(join(dir, 'kept.txt'), 'a\nb\nstaged\n')
    await run('add', 'kept.txt')
    await writeFile(join(dir, 'kept.txt'), 'a\nb\nc\n') // unstaged edit
    await writeFile(join(dir, 'staged.txt'), 'one\n')
    await run('add', 'staged.txt')
    await rm(join(dir, 'gone.txt'))
    await mkdir(join(dir, 'sub'))
    await writeFile(join(dir, 'sub', 'new.txt'), '1\n2\n3') // untracked, no final newline
    await writeFile(join(dir, 'ignored.txt'), 'nope\n')

    const changes = await readWorktreeChanges(join(dir, 'sub'), 100) // from a subfolder too
    const byPath = Object.fromEntries(changes.unstaged.files.map((f) => [f.path, f]))
    assert.deepEqual(Object.keys(byPath).sort(), ['gone.txt', 'kept.txt', 'sub/new.txt'])
    assert.deepEqual(byPath['kept.txt'], { status: 'M', path: 'kept.txt', added: 1, deleted: 1 })
    assert.deepEqual(changes.staged.files.map(({ path }) => path), ['kept.txt', 'staged.txt'])
    assert.deepEqual(byPath['gone.txt'], { status: 'D', path: 'gone.txt', added: 0, deleted: 1 })
    assert.deepEqual(byPath['sub/new.txt'], { status: 'A', path: 'sub/new.txt', added: 3, deleted: 0, untracked: true })
    assert.match(changes.head ?? '', /^[0-9a-f]{40}$/)
    assert.equal(changes.unstaged.truncated, false)
    assert.equal(changes.headMessage, 'init')
    assert.match((await readFileDiff(dir, { rev: 'worktree', layer: 'staged', file: 'kept.txt' })).patch, /\+staged/)
    assert.match((await readFileDiff(dir, { rev: 'worktree', layer: 'unstaged', file: 'kept.txt' })).patch, /-staged/)

    const capped = await readWorktreeChanges(dir, 2)
    assert.equal(capped.unstaged.files.length, 2)
    assert.equal(capped.unstaged.truncated, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stashes are listed apart from the graph, with their base and untracked files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-stash-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q', '-b', 'main')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await run('add', '.')
    await run('commit', '-q', '-m', 'init')
    const head = (await run('rev-parse', 'HEAD')).trim()
    assert.deepEqual(await readStashes(dir, 10), [])

    await writeFile(join(dir, 'a.txt'), 'a\nb\n')
    await run('stash', 'push', '-q')
    await writeFile(join(dir, 'a.txt'), 'a\nc\n')
    await writeFile(join(dir, 'new.txt'), 'n\n')
    await run('stash', 'push', '-q', '--include-untracked', '-m', 'with: a colon')

    const stashes = await readStashes(dir, 10)
    assert.deepEqual(
      stashes.map((s) => [s.index, s.message, s.branch, s.base, Boolean(s.untracked)]),
      [
        [0, 'with: a colon', 'main', head, true],
        [1, 'WIP on main', 'main', head, false]
      ]
    )
    assert.equal(await stashAt(dir, 1), stashes[1].hash)
    assert.equal(await stashAt(dir, 2), null)
    assert.deepEqual(await readUntrackedOfStash(dir, stashes[0].untracked!), [
      { status: 'A', path: 'new.txt', added: 1, deleted: 0, untracked: true, rev: stashes[0].untracked }
    ])
    // The graph has the real commit only: no stash, no helper commits.
    assert.deepEqual((await readCommits(dir, { skip: 0, limit: 10, remotes: [] })).map((c) => c.hash), [head])
    assert.equal((await readStashes(dir, 1)).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('file actions use exact paths, preserve the index on unstaged discard, and can commit and amend', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forca-file-actions-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    const act = async (action: GitAction) => {
      const built = buildArgs(action, { remotes: [] })
      assert.ok(built.ok)
      await run(...built.args)
      if (built.after) await run(...built.after)
    }
    await run('init', '-q', '-b', 'main')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    const file = 'a[1].txt'
    await writeFile(join(dir, file), 'initial\n')
    await writeFile(join(dir, 'a1.txt'), 'outside selection\n')
    await writeFile(join(dir, 'before-first-commit.txt'), 'discard this staged addition\n')
    await act({ kind: 'stageFiles', paths: ['before-first-commit.txt'] })
    await act({ kind: 'discardFiles', head: null, staged: true, paths: ['before-first-commit.txt'], untracked: [] })
    await assert.rejects(access(join(dir, 'before-first-commit.txt')))
    await act({ kind: 'stageFiles', paths: [file] })
    assert.deepEqual((await readWorktreeChanges(dir, 100)).staged.files.map((item) => item.path), [file])
    await act({ kind: 'unstageFiles', paths: [file] })
    assert.equal((await readWorktreeChanges(dir, 100)).staged.files.length, 0)
    await act({ kind: 'stageFiles' })
    const commit = { kind: 'commitChanges', head: null, branch: 'main', subject: 'Initial subject', description: 'Description', amend: false } as const
    await act(commit)
    const head = (await run('rev-parse', 'HEAD')).trim()
    await writeFile(join(dir, file), 'staged\n')
    await act({ kind: 'stageFiles', paths: [file] })
    await writeFile(join(dir, file), 'unstaged\n')
    await writeFile(join(dir, 'temporary.txt'), 'discard this\n')
    await act({ kind: 'discardFiles', head, staged: false, paths: [file], untracked: ['temporary.txt'] })
    assert.equal(await readFile(join(dir, file), 'utf8'), 'staged\n')
    await assert.rejects(access(join(dir, 'temporary.txt')))
    assert.equal(await readFile(join(dir, 'a1.txt'), 'utf8'), 'outside selection\n')
    await act({ ...commit, head, amend: true, subject: 'Amended subject' })
    assert.equal((await run('rev-list', '--count', 'HEAD')).trim(), '1')
    assert.equal((await readWorktreeChanges(dir, 100)).headMessage, 'Amended subject\n\nDescription')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parseRefList splits branches from tags and caps the tags', () => {
  const out = ['refs/heads/main\0/repo', 'refs/tags/v2\0', 'refs/heads/feat/x\0', 'refs/tags/v1\0', ''].join('\n')
  assert.deepEqual(parseRefList(out, 10), {
    branches: [
      { name: 'main', worktree: '/repo' },
      { name: 'feat/x', worktree: null }
    ],
    tags: ['v2', 'v1'],
    tagsTruncated: false
  })
  assert.deepEqual(parseRefList(out, 1).tags, ['v2'])
  assert.equal(parseRefList(out, 1).tagsTruncated, true)
  // Without %(worktreepath) (git before 2.23) a line is the ref name alone.
  assert.deepEqual(parseRefList('refs/heads/main\n', 10).branches, [{ name: 'main', worktree: null }])
})

test('readRefList reads local branches with their worktree, and tags', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-refs-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q', '-b', 'main')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await run('add', '.')
    await run('commit', '-q', '-m', 'init')
    await run('branch', 'feat/x')
    await run('tag', 'v1.0')
    await run('update-ref', 'refs/remotes/origin/main', 'HEAD') // remote branches stay out

    const refs = await readRefList(dir, 100)
    assert.deepEqual(refs.branches.map((b) => b.name).sort(), ['feat/x', 'main'])
    assert.ok(refs.branches.find((b) => b.name === 'main')?.worktree)
    assert.equal(refs.branches.find((b) => b.name === 'feat/x')?.worktree, null)
    assert.deepEqual(refs.tags, ['v1.0'])

    await run('tag', '-a', 'v2.0', '-m', 'Annotated release')
    await run('tag', 'file-v1', 'HEAD:a.txt')
    await run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    await run('remote', 'add', 'origin', '.')
    await run('branch', '--set-upstream-to=origin/main', 'main')
    const hash = (await run('rev-parse', 'HEAD')).trim()
    assert.deepEqual(await readRefTargets(dir), {
      refs: [
        { kind: 'branch', name: 'feat/x', hash },
        { kind: 'branch', name: 'main', hash, upstream: 'refs/remotes/origin/main' },
        { kind: 'remote', name: 'origin/main', hash },
        { kind: 'tag', name: 'v1.0', hash },
        { kind: 'tag', name: 'v2.0', hash }
      ],
      truncated: false
    })

    await run('switch', '-q', '--detach', 'refs/tags/v1.0') // what checkoutTag runs
    assert.equal((await run('rev-parse', '--abbrev-ref', 'HEAD')).trim(), 'HEAD')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('fast-forward advances only the named branch and protects checked out or diverged branches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-fast-forward-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q', '-b', 'main')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await run('commit', '--allow-empty', '-qm', 'base')
    const base = (await run('rev-parse', 'HEAD')).trim()
    await run('branch', 'topic')
    await run('branch', 'held')
    await run('worktree', 'add', '-q', join(dir, 'linked'), 'held')
    await run('switch', '-qc', 'source')
    await run('commit', '--allow-empty', '-qm', 'upstream')
    const tip = (await run('rev-parse', 'HEAD')).trim()
    const upstream = 'refs/remotes/origin/main'
    await run('update-ref', upstream, tip)
    await run('switch', '-q', 'main')

    const fastForward = (branch: string, current: boolean) => {
      const built = buildArgs({ kind: 'fastForwardBranch', branch, upstream, current }, { remotes: ['origin'] })
      assert.ok(built.ok)
      return run(...built.args)
    }
    const tipOf = async (ref: string) => (await run('rev-parse', ref)).trim()
    await fastForward('topic', false)
    assert.equal(await tipOf('topic'), tip)
    assert.equal(await tipOf('HEAD'), base)
    assert.equal((await run('branch', '--show-current')).trim(), 'main')

    await assert.rejects(fastForward('held', false), /checked out/)
    await assert.rejects(fastForward('main', false), /checked out/)
    assert.equal(await tipOf('held'), base)
    assert.equal(await tipOf('main'), base)

    await run('commit', '--allow-empty', '-qm', 'diverged')
    const diverged = await tipOf('HEAD')
    await run('branch', 'diverged')
    await assert.rejects(fastForward('main', true), /fast-forward/)
    await assert.rejects(fastForward('diverged', false), /non-fast-forward/)
    assert.equal(await tipOf('main'), diverged)
    assert.equal(await tipOf('diverged'), diverged)

    await run('switch', '-qc', 'behind', base)
    await fastForward('behind', true)
    assert.equal(await tipOf('HEAD'), tip)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('GitHub remote badges use the resolved hostname and return names only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-github-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q')
    await run('remote', 'add', 'origin', 'git@github.com:owner/repo.git')
    await run('remote', 'add', 'ssh', 'ssh://git@ssh.github.com:443/owner/repo.git')
    await run('remote', 'add', 'alias', 'gh:owner/repo.git')
    await run('config', 'url.https://github.com/.insteadOf', 'gh:')
    await run('remote', 'add', 'other', 'https://github.com@elsewhere.example/owner/repo.git')
    await run('remote', 'add', 'local', '/tmp/github.com/repo.git')
    const github = await readGitHubRepositories(dir, ['origin', 'ssh', 'alias', 'other', 'local', 'missing'])
    assert.deepEqual(github.map(({ name }) => name), ['origin', 'ssh', 'alias'])
    assert.equal(github[0].repository, 'owner/repo')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a search in a repo without commits finds nothing, in any scope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-empty-'))
  try {
    await git(dir, ['init', '-q'])
    for (const scope of ['all', 'branch'] as const) {
      assert.deepEqual(await searchCommits(dir, ['fix'], { limit: 10, remotes: [], scope }), { commits: [], truncated: false })
      assert.deepEqual((await searchCommits(dir, ['abcdef1'], { limit: 10, remotes: [], scope })).commits, [])
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('search finds commits by subject, body and branch name, and remote branches can be left out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-search-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    const commit = async (file: string, ...message: string[]) => {
      await writeFile(join(dir, file), `${file}\n`)
      await run('add', '.')
      await run('commit', '-q', ...message.flatMap((m) => ['-m', m]))
      return (await run('rev-parse', 'HEAD')).trim()
    }
    await run('init', '-q', '-b', 'main')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    const first = await commit('a', 'Add the Parser')
    const second = await commit('b', 'Tidy up', 'Nothing much.\nThe parser keeps its lanes straight.\nUpdated in 2024.')
    await run('branch', 'feature/parser-rewrite')
    const third = await commit('c', 'Unrelated work')
    await run('switch', '-q', '-c', 'side', first)
    const hiddenAncestor = await commit('between', 'An undecorated remote ancestor')
    const away = await commit('d', 'Parser only on the remote')
    await run('update-ref', 'refs/remotes/origin/far', away)
    await run('switch', '-q', 'main')
    await run('branch', '-q', '-D', 'side')
    const opts = { limit: 10, remotes: ['origin'] }
    const hashes = async (query: string[], more = {}) => (await searchCommits(dir, query, { ...opts, ...more })).commits.map((c) => c.hash).sort()

    assert.deepEqual(await hashes(['parser']), [first, second, away].sort())
    assert.deepEqual(await hashes(['parser'], { showRemotes: false }), [first, second].sort())
    assert.deepEqual(await hashes(['parser', 'lanes']), [second])
    assert.deepEqual(await hashes(['rewrite']), [second]) // the branch points at it
    assert.deepEqual(await hashes(['main']), [third])
    assert.deepEqual(await hashes(['far']), [away])
    assert.deepEqual(await hashes(['far'], { showRemotes: false }), [])
    assert.deepEqual(await hashes(['.*']), []) // text, not a pattern
    assert.deepEqual(await hashes([]), [])
    const found = (await searchCommits(dir, ['lanes'], opts)).commits[0]
    assert.equal(found.excerpt, 'The parser keeps its lanes straight.')
    assert.equal((await searchCommits(dir, ['add'], opts)).commits[0].excerpt, undefined)
    assert.deepEqual(await searchCommits(dir, ['parser'], { ...opts, limit: 1 }).then((r) => [r.commits.length, r.truncated]), [1, true])

    // Only what HEAD (main) reaches.
    assert.deepEqual(await hashes(['parser'], { scope: 'branch' }), [first, second].sort())
    assert.deepEqual(await hashes(['rewrite'], { scope: 'branch' }), [second])
    assert.deepEqual(await hashes(['2024']), [second]) // a hex-looking word still works as text

    // A lone hex word also finds the commit whose hash starts with it, first whatever its date.
    assert.equal((await searchCommits(dir, [first.slice(0, 7)], opts)).commits[0].hash, first)
    assert.deepEqual(await hashes([first]), [first])
    assert.deepEqual(await hashes([away.slice(0, 8)]), [away])
    assert.deepEqual(await hashes([away.slice(0, 8)], { showRemotes: false }), [])
    assert.deepEqual(await hashes([away.slice(0, 8)], { scope: 'branch' }), [])
    assert.deepEqual(await hashes([third.slice(0, 8)], { scope: 'branch' }), [third])

    const all = await readCommits(dir, { skip: 0, limit: 10, remotes: ['origin'] })
    const local = await readCommits(dir, { skip: 0, limit: 10, remotes: ['origin'], showRemotes: false })
    const signal = AbortSignal.timeout(5000)
    const email = await readCommitAuthorEmail(dir, third, signal)
    assert.equal(await publishedAuthorCommit(dir, email, 'origin', signal), away)
    assert.equal(await publishedAuthorCommit(dir, 'someone-else@example.com', 'origin', signal), null)
    assert.deepEqual(all.filter((c) => c.remoteOnly).map((c) => c.hash), [away, hiddenAncestor])
    assert.equal((await searchCommits(dir, ['far'], opts)).commits[0]?.remoteOnly, true)
    assert.ok(!local.some((c) => c.hash === away))
    assert.equal(local.length, 3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('search resolves a full SHA-256 and an abbreviated SHA-256 in a real repository', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-sha256-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q', '--object-format=sha256')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await run('commit', '-q', '--allow-empty', '-m', 'Earlier commit')
    const hash = (await run('rev-parse', 'HEAD')).trim()
    await run('commit', '-q', '--allow-empty', '-m', 'Newer commit')
    assert.equal(hash.length, 64)
    for (const term of [hash, hash.slice(0, 6)]) {
      const result = await searchCommits(dir, [term], { limit: 1, remotes: [] })
      assert.deepEqual(result.commits.map((commit) => commit.hash), [hash])
      assert.equal(result.truncated, false)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the graph and the search leave out the commits Orca keeps under refs/orca (agent checkpoints)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-orca-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q', '-b', 'main')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await run('add', '.')
    await run('commit', '-q', '-m', 'init')
    const head = (await run('rev-parse', 'HEAD')).trim()
    // What Orca does each agent turn: a snapshot commit on top of HEAD, kept by a ref of its own.
    const tree = (await run('rev-parse', 'HEAD^{tree}')).trim()
    const checkpoint = (await run('commit-tree', tree, '-p', head, '-m', 'orca checkpoint')).trim()
    await run('update-ref', 'refs/orca/checkpoints/abc/turn-1', checkpoint)

    const commits = await readCommits(dir, { skip: 0, limit: 10, remotes: [] })
    assert.deepEqual(commits.map((c) => c.hash), [head])
    const found = await searchCommits(dir, ['checkpoint'], { limit: 10, remotes: [] })
    assert.deepEqual(found.commits, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** A repo with: a root commit, then a commit that edits, renames and touches glob-named files. */
async function diffRepo(): Promise<{ dir: string; root: string; head: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'finline-diff-'))
  const run = (...args: string[]) => git(dir, args)
  await run('init', '-q')
  await run('config', 'user.email', 'test@example.com')
  await run('config', 'user.name', 'Test')
  const body = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`)
  await mkdir(join(dir, 'sub'))
  await writeFile(join(dir, 'sub', 'big.txt'), body.join('\n') + '\n')
  await writeFile(join(dir, 'old-name.txt'), 'one\ntwo\nthree\nfour\n')
  await writeFile(join(dir, '[id].tsx'), 'bracket\n')
  await writeFile(join(dir, 'i.tsx'), 'plain\n')
  await run('add', '.')
  await run('commit', '-q', '-m', 'root')
  const root = (await run('rev-parse', 'HEAD')).trim()
  body[99] = 'line one hundred'
  await writeFile(join(dir, 'sub', 'big.txt'), body.join('\n') + '\n')
  await run('mv', 'old-name.txt', 'new-name.txt')
  await writeFile(join(dir, 'new-name.txt'), 'one\ntwo\nthree\nFOUR\n')
  await writeFile(join(dir, '[id].tsx'), 'bracket 2\n')
  await writeFile(join(dir, 'i.tsx'), 'plain 2\n')
  await run('add', '-A')
  await run('commit', '-q', '-m', 'second')
  const head = (await run('rev-parse', 'HEAD')).trim()
  return { dir, root, head }
}

const files = (patch: string) => (patch.match(/^diff --git /gm) ?? []).length
const changed = (patch: string) => parsePatch(patch).hunks.flatMap((h) => h.lines.filter((l) => l.kind !== ' '))

test('file diff of a commit is the whole file against its first parent', async () => {
  const { dir, root, head } = await diffRepo()
  try {
    const diff = await readFileDiff(dir, { rev: head, file: 'sub/big.txt' })
    assert.equal(diff.oldRev, root)
    assert.equal(diff.newRev, head)
    assert.equal(diff.partial, false)
    assert.equal(diff.truncated, false)
    const { hunks } = parsePatch(diff.patch)
    assert.equal(hunks.length, 1)
    assert.equal(hunks[0].lines.length, 201) // 199 unchanged, one removed, one added
    assert.deepEqual(changed(diff.patch), [
      { kind: '-', text: 'line 100' },
      { kind: '+', text: 'line one hundred' }
    ])
    // Paths are relative to the repository root, wherever the workspace sits inside it.
    const fromSub = await readFileDiff(join(dir, 'sub'), { rev: head, file: 'sub/big.txt' })
    assert.equal(fromSub.patch, diff.patch)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('file diff of a root commit has nothing on the left', async () => {
  const { dir, root } = await diffRepo()
  try {
    const diff = await readFileDiff(dir, { rev: root, file: 'i.tsx' })
    assert.equal(diff.oldRev, null)
    assert.equal(diff.newRev, root)
    assert.deepEqual(changed(diff.patch), [{ kind: '+', text: 'plain' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('file diff follows a rename', async () => {
  const { dir, head } = await diffRepo()
  try {
    const diff = await readFileDiff(dir, { rev: head, file: 'new-name.txt', from: 'old-name.txt' })
    assert.equal(files(diff.patch), 1)
    assert.match(diff.patch, /^rename from old-name\.txt$/m)
    assert.deepEqual(changed(diff.patch), [
      { kind: '-', text: 'four' },
      { kind: '+', text: 'FOUR' }
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('file history follows a rename and blame and export still work at a deleted revision', async () => {
  const { dir, root, head } = await diffRepo()
  const run = (...args: string[]) => git(dir, args)
  try {
    const history = await readFileHistory(dir, head, 'new-name.txt', 1)
    assert.equal(history.hasMore, true)
    assert.deepEqual(history.revisions.map(({ commit, file }) => [commit.hash, file.path, file.from]), [
      [head, 'new-name.txt', 'old-name.txt']
    ])
    await run('rm', '-q', 'new-name.txt')
    await run('commit', '-qm', 'delete')
    const deletion = (await run('rev-parse', 'HEAD')).trim()
    const all = await readFileHistory(dir, deletion, 'new-name.txt', 10)
    assert.deepEqual(all.revisions.map(({ commit, file }) => [commit.hash, file.status, file.path]), [
      [deletion, 'D', 'new-name.txt'], [head, 'R', 'new-name.txt'], [root, 'A', 'old-name.txt']
    ])
    const blame = await readFileBlame(dir, deletion, 'new-name.txt')
    assert.deepEqual(blame.lines.map(({ hash, text }) => [hash, text]), [
      [root, 'one'], [root, 'two'], [root, 'three'], [head, 'FOUR']
    ])
    assert.equal((await readFileVersion(dir, deletion, 'new-name.txt', 1024)).toString(), 'one\ntwo\nthree\nFOUR\n')
    await assert.rejects(readFileVersion(dir, deletion, 'new-name.txt', 3), /too large/)
    assert.equal((await readFileHistory(dir, head, '[id].tsx', 10)).revisions.length, 2)
    const oid = 'a'.repeat(64)
    await writeFile(join(dir, 'archive.dat'), `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 12345\n`)
    await run('add', 'archive.dat')
    await run('commit', '-qm', 'save pointer')
    const tip = (await run('rev-parse', 'HEAD')).trim()
    assert.deepEqual(await readLfsPointer(dir, tip, 'archive.dat'), { oid, size: 12345 })
    assert.equal(await readLfsPointer(dir, tip, '[id].tsx'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('file diff shows a file renamed without a change as all added', async () => {
  const { dir } = await diffRepo()
  try {
    await git(dir, ['mv', 'i.tsx', 'moved.tsx'])
    await git(dir, ['commit', '-q', '-m', 'move'])
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim()
    const diff = await readFileDiff(dir, { rev: head, file: 'moved.tsx', from: 'i.tsx' })
    assert.equal(diff.from, 'i.tsx')
    assert.deepEqual(changed(diff.patch), [{ kind: '+', text: 'plain 2' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('file diff takes a name with glob characters literally', async () => {
  const { dir, head } = await diffRepo()
  try {
    const diff = await readFileDiff(dir, { rev: head, file: '[id].tsx' })
    assert.equal(files(diff.patch), 1)
    assert.deepEqual(changed(diff.patch), [
      { kind: '-', text: 'bracket' },
      { kind: '+', text: 'bracket 2' }
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('file diff of the working tree covers edits and untracked files', async () => {
  const { dir, head } = await diffRepo()
  try {
    await writeFile(join(dir, 'i.tsx'), 'plain 3\n')
    await writeFile(join(dir, 'fresh.txt'), 'a\nb') // untracked, no final newline
    await writeFile(join(dir, 'blob.bin'), Buffer.from([1, 0, 2]))
    const edit = await readFileDiff(dir, { rev: 'worktree', file: 'i.tsx' })
    assert.equal(edit.oldRev, head)
    assert.equal(edit.newRev, null)
    assert.deepEqual(changed(edit.patch), [
      { kind: '-', text: 'plain 2' },
      { kind: '+', text: 'plain 3' }
    ])
    const fresh = await readFileDiff(dir, { rev: 'worktree', file: 'fresh.txt' })
    assert.equal(fresh.oldRev, null)
    assert.deepEqual(changed(fresh.patch), [
      { kind: '+', text: 'a' },
      { kind: '+', text: 'b' }
    ])
    assert.equal(parsePatch((await readFileDiff(dir, { rev: 'worktree', file: 'blob.bin' })).patch).binary, true)
    // A file with no changes at all has an empty patch.
    assert.equal((await readFileDiff(dir, { rev: 'worktree', file: 'new-name.txt' })).patch, '')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('file diff too big for one answer falls back to changed regions, then is cut', async () => {
  const { dir, head } = await diffRepo()
  try {
    const partial = await readFileDiff(dir, { rev: head, file: 'sub/big.txt' }, undefined, 800)
    assert.equal(partial.partial, true)
    assert.equal(partial.truncated, false)
    assert.equal(parsePatch(partial.patch).hunks[0].lines.length, 8) // 3 + 2 + 3
    const cut = await readFileDiff(dir, { rev: head, file: 'sub/big.txt' }, undefined, 150)
    assert.equal(cut.partial, true)
    assert.equal(cut.truncated, true)
    assert.ok(cut.patch.length <= 150)
    assert.ok(cut.patch.endsWith('\n'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// A ticket is a file anyone can commit, so its `rev` is untrusted: a hex string can name a blob,
// and `git show` prints a blob's content, which must never become git arguments.
test('refuses a rev that is not a commit, whatever the object holds', async () => {
  const { dir } = await diffRepo()
  const target = join(dir, 'PWNED')
  try {
    await writeFile(join(dir, 'payload'), `--output=${target} HEAD`)
    const blob = (await git(dir, ['hash-object', '-w', 'payload'])).trim()
    await assert.rejects(readFileDiff(dir, { rev: blob, file: 'i.tsx' }))
    await assert.rejects(readCommitDetails(dir, blob, 100))
    await assert.rejects(access(target))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the size limit counts the bytes of the answer, not characters', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-cjk-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    const body = Array.from({ length: 300 }, () => 'あ'.repeat(20))
    await writeFile(join(dir, 'ja.txt'), body.join('\n') + '\n')
    await run('add', '.')
    await run('commit', '-q', '-m', 'one')
    body[150] = 'い'.repeat(20)
    await writeFile(join(dir, 'ja.txt'), body.join('\n') + '\n')
    await run('commit', '-q', '-am', 'two')
    const head = (await run('rev-parse', 'HEAD')).trim()
    // About 6,700 characters whole, but about 19,000 bytes as JSON.
    const diff = await readFileDiff(dir, { rev: head, file: 'ja.txt' }, undefined, 10_000)
    assert.equal(diff.partial, true)
    assert.equal(diff.truncated, false)
    const cut = await readFileDiff(dir, { rev: head, file: 'ja.txt' }, undefined, 400)
    assert.equal(cut.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(cut.patch)) <= 400)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an untracked symbolic link shows its target, not the file it points at', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-link-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await run('add', '.')
    await run('commit', '-q', '-m', 'init')
    const secret = join(await mkdtemp(join(tmpdir(), 'finline-secret-')), 'secret.txt')
    await writeFile(secret, 'do not show\n')
    try {
      await symlink(secret, join(dir, 'link.txt'))
    } catch {
      t.skip('this system does not let us make symbolic links')
      return
    }
    const diff = await readFileDiff(dir, { rev: 'worktree', file: 'link.txt' })
    assert.ok(diff.patch.includes(`+${secret}`))
    assert.ok(!diff.patch.includes('do not show'))
    await rm(dirname(secret), { recursive: true, force: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { git, gitRoot, resolveCommit, runGit } from './git.ts'
import { WORKTREE_REV } from './target.ts'
import type { DiffTarget } from './types.ts'

function native(program: string, args: string[], signal?: AbortSignal, timeout = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { encoding: 'utf8', maxBuffer: 64 * 1024, windowsHide: true, timeout, signal }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message))
      else resolve(stdout.trim())
    })
  })
}

export async function openGhostty(cwd: string, signal?: AbortSignal): Promise<void> {
  const root = await gitRoot(cwd, signal)
  if (process.platform === 'darwin') await native('/usr/bin/open', ['-na', 'Ghostty', '--args', `--working-directory=${root}`], signal)
  else if (process.platform === 'win32') await native('wt.exe', ['-d', root], signal)
  else await native('ghostty', [`--working-directory=${root}`], signal)
}

export async function openDesktopFile(
  cwd: string,
  kind: 'folder' | 'reveal' | 'open' | 'openWith',
  file: string | undefined,
  signal?: AbortSignal
): Promise<void> {
  const root = await realpath(await gitRoot(cwd, signal))
  let target = file ? join(root, ...file.split('/')) : root
  let select = kind === 'reveal' && Boolean(file)
  while (kind === 'reveal' && target !== root && !(await lstat(target).catch(() => null))) {
    target = dirname(target)
    select = false
  }
  const actual = await realpath(target)
  const relativePath = relative(root, actual)
  if (isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    throw new Error('This file points outside the repository.')
  }
  if (process.platform === 'darwin') {
    if (kind === 'openWith') {
      let application: string
      try {
        application = await native('/usr/bin/osascript', [
          '-e', 'set appChoice to choose application with prompt "Open this file with:" as alias',
          '-e', 'return POSIX path of appChoice'
        ], signal, 110_000)
      } catch (error) {
        if (/\(-128\)/.test((error as Error).message)) return
        throw error
      }
      await native('/usr/bin/open', ['-a', application, target], signal)
    } else {
      await native('/usr/bin/open', select ? ['-R', target] : [target], signal)
    }
  } else if (process.platform === 'win32') {
    if (kind === 'openWith') await native('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', target], signal, 110_000)
    else if (kind === 'open') await native('rundll32.exe', ['shell32.dll,ShellExec_RunDLL', target], signal)
    else await native('explorer.exe', [select ? `/select,${target}` : target], signal).catch((error: Error) => {
      // Explorer's existing shell process can accept a request even when its launcher exits 1.
      if (!error.message.startsWith('Command failed: explorer.exe')) throw error
    })
  } else {
    if (kind === 'openWith') throw new Error('Application selection is available on macOS and Windows.')
    await native('xdg-open', [select ? dirname(target) : target], signal)
  }
}

export async function openExternalDiff(cwd: string, target: DiffTarget, signal?: AbortSignal): Promise<void> {
  const readConfig = (key: string) => git(cwd, ['config', '--get', key], signal).then((out) => out.trim(), () => '')
  const tool = await readConfig('diff.guitool') || await readConfig('diff.tool')
  if (!tool) throw new Error('No external diff tool is configured. Set Git’s diff.tool or diff.guitool first.')
  let range: string[]
  if (target.rev === WORKTREE_REV) {
    range = target.layer === 'staged' ? ['--cached'] : target.layer === 'unstaged' ? [] : ['HEAD']
  } else {
    const { hash, parents } = await resolveCommit(cwd, target.rev, signal)
    const before = parents[0] ?? (await git(cwd, ['hash-object', '-t', 'tree', '--stdin'], signal, '')).trim()
    range = [before, hash]
  }
  const root = await gitRoot(cwd, signal)
  const result = await runGit(root, ['--literal-pathspecs', 'difftool', '--no-prompt', `--tool=${tool}`,
    '-M', ...range, '--', ...(target.from ? [target.from] : []), target.file], { timeoutMs: 110_000, signal })
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Git could not launch the configured diff tool.')
}

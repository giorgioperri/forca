import { execFile } from 'node:child_process'
import { githubAvatarUrl } from './avatars.ts'

const MAX_IMAGE_BYTES = 48 * 1024
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const AVATAR_HOST = 'https://avatars.githubusercontent.com'
const publicRepositories = new Map<string, Promise<boolean>>()

async function githubJson(path: string, signal: AbortSignal): Promise<unknown> {
  try {
    const response = await fetch(`https://api.github.com${path}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
      redirect: 'error',
      headers: { accept: 'application/vnd.github+json' }
    })
    if (response.ok) return await response.json()
    await response.body?.cancel()
  } catch {
    // An authenticated lookup can still work when the anonymous API is unavailable.
  }
  return null
}

export async function isPublicGitHubRepository(repository: string): Promise<boolean> {
  let pending = publicRepositories.get(repository)
  if (!pending) {
    pending = githubJson(`/repos/${repository}`, AbortSignal.timeout(3500))
      .then((data) => (data as { private?: boolean } | null)?.private === false)
    if (publicRepositories.size >= 128) publicRepositories.delete(publicRepositories.keys().next().value!)
    publicRepositories.set(repository, pending)
  }
  return pending
}

/** Let gh use its existing account. Forca never requests or reads an access token. */
function authenticatedGitHubJson(endpoint: string, query: string, signal: AbortSignal): Promise<unknown> {
  const candidates = process.platform === 'darwin' ? ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'] : ['gh']
  const args = ['api', '--hostname', 'github.com', endpoint, '--jq', query]
  return new Promise((resolve) => {
    const run = (index: number) => {
      const child = execFile(candidates[index], args, {
        encoding: 'utf8', maxBuffer: 16 * 1024, timeout: 3500, signal, windowsHide: true,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }
      }, (error, stdout) => {
        if (error?.code === 'ENOENT' && index + 1 < candidates.length && !signal.aborted) {
          run(index + 1)
          return
        }
        try {
          resolve(error ? null : JSON.parse(stdout))
        } catch {
          resolve(null)
        }
      })
      child.stdin?.end()
    }
    run(0)
  })
}

let currentProfile: Promise<{ id: number; email: string } | null> | undefined

export async function fetchOwnAuthorAvatar(email: string, signal: AbortSignal): Promise<string | null> {
  if (!email || signal.aborted) return null
  currentProfile ??= authenticatedGitHubJson('user', '{id,email}', AbortSignal.timeout(3500)).then((data) => {
    const profile = data as { id?: unknown; email?: unknown } | null
    return typeof profile?.id === 'number' && Number.isSafeInteger(profile.id) && typeof profile.email === 'string'
      ? { id: profile.id, email: profile.email.trim().toLowerCase() }
      : null
  })
  const profile = await currentProfile
  if (profile?.email !== email.trim().toLowerCase()) return null
  return fetchGitHubAvatar(`id:${profile.id}`, signal)
}

export async function fetchPublishedAuthorAvatar(repository: string, hash: string, isPublic: boolean, signal: AbortSignal): Promise<string | null> {
  // The list API supplies author associations without downloading the diff of the commit.
  const endpoint = `repos/${repository}/commits?sha=${hash}&per_page=1`
  const anonymous = isPublic ? await githubJson(`/${endpoint}`, signal) : null
  const entry = (Array.isArray(anonymous) ? anonymous[0] : await authenticatedGitHubJson(
    endpoint, '.[0] | {sha, author: {id: .author.id}}', signal
  )) as { sha?: string; author?: { id?: number } } | null | undefined
  const id = entry?.author?.id
  return entry?.sha === hash && Number.isSafeInteger(id) ? fetchGitHubAvatar(`id:${id}`, signal) : null
}

export async function fetchGitHubAvatar(account: unknown, signal: AbortSignal): Promise<string | null> {
  const url = githubAvatarUrl(account)
  if (!url) return null
  const request = { signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]), redirect: 'manual' as const }
  try {
    let response = await fetch(url, request)
    if (url.origin === 'https://github.com' && response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) return null
      const target = new URL(location, url)
      // Username avatars redirect to GitHub's numeric avatar CDN. Never follow other URLs.
      if (target.origin !== AVATAR_HOST || !/^\/u\/\d+$/.test(target.pathname)) return null
      response = await fetch(`${target.origin}${target.pathname}?s=40`, request)
    }
    const type = response.headers.get('content-type')?.split(';')[0] ?? ''
    if (!response.ok || !IMAGE_TYPES.has(type) || !response.body || Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) {
      await response.body?.cancel()
      return null
    }
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = response.body.getReader()
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > MAX_IMAGE_BYTES) {
        await reader.cancel()
        return null
      }
      chunks.push(chunk.value)
    }
    return size ? `data:${type};base64,${Buffer.concat(chunks).toString('base64')}` : null
  } catch {
    return null
  }
}

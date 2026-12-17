import type { AuthorAvatar } from './types.ts'

const GITHUB_ACCOUNT = /^(?:(\d{1,16})\+)?([a-z0-9][a-z0-9-]{0,38})@users\.noreply\.github\.com$/

export function avatarSeed(value: string): number {
  let hash = 2166136261
  for (const char of value) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619)
  return hash >>> 0
}

/** Keep the email in the worker. Only a public GitHub account or a local identicon seed is sent. */
export function authorAvatar(author: string, email = ''): AuthorAvatar {
  const identity = email.trim().toLowerCase()
  const seed = avatarSeed(identity || author.trim().toLowerCase())
  const account = GITHUB_ACCOUNT.exec(identity)
  if (!account) return { seed }
  const [, id, login] = account
  return { seed, github: id ? `id:${id}` : `login:${login}` }
}

export function githubAvatarUrl(account: unknown): URL | null {
  if (typeof account !== 'string') return null
  const id = /^id:(\d{1,16})$/.exec(account)?.[1]
  if (id) return new URL(`https://avatars.githubusercontent.com/u/${id}?s=40`)
  const login = /^login:([a-z0-9][a-z0-9-]{0,38})$/.exec(account)?.[1]
  return login ? new URL(`https://github.com/${login}.png?size=40`) : null
}

/** Extract a GitHub owner/repo from a configured fetch URL without exposing credentials. */
export function githubRepository(remoteUrl: string): string | null {
  const url = remoteUrl.includes('://') ? URL.parse(remoteUrl) : null
  const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(remoteUrl)
  const host = url?.hostname ?? scp?.[1]
  if (!/^(?:ssh\.)?github\.com$/i.test(host ?? '')) return null
  const path = (url?.pathname ?? scp?.[2] ?? '').replace(/^\/|\/$/g, '').replace(/\.git$/i, '')
  return /^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(path) && !path.endsWith('/.') && !path.endsWith('/..') ? path : null
}

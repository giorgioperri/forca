import { avatarSeed } from '../avatars.ts'
import type { AuthorAvatar } from '../types.ts'
import { el, svg } from './dom.ts'
import { orca } from './frame.ts'

const cache = new Map<string, Promise<string | null>>()
type AvatarRequest = { account: string } | { path: string; hash: string }
interface Lookup { key: string; request: AvatarRequest }
const accounts = new WeakMap<Element, Lookup>()
const observer = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting || !(target instanceof HTMLElement)) continue
    observer.unobserve(target)
    const lookup = accounts.get(target)
    if (lookup) void showProfile(target, lookup)
  }
})

export function resetHistoryAvatars(): void {
  observer.disconnect()
}

async function showProfile(node: HTMLElement, { key, request }: Lookup): Promise<void> {
  let pending = cache.get(key)
  if (!pending) {
    pending = Promise.resolve()
      .then(() => orca.plugin.request('author.avatar', request, { timeoutMs: 9000 }))
      .then(({ image }) => typeof image === 'string' && /^data:image\/(?:png|jpeg|webp);base64,/.test(image) ? image : null)
      .catch(() => null)
    if (cache.size >= 256) cache.delete(cache.keys().next().value!)
    cache.set(key, pending)
  }
  const source = await pending
  if (!source || !node.isConnected) return
  const image = el('img', '')
  image.alt = ''
  image.addEventListener('load', () => node.replaceChildren(image), { once: true })
  image.src = source
}

export function renderAuthorAvatar(name: string, identity?: AuthorAvatar, commit?: { path: string; hash: string }, defer = true): HTMLElement {
  const seed = identity?.seed ?? avatarSeed(name.toLowerCase())
  const node = el('span', 'author-avatar')
  node.setAttribute('aria-hidden', 'true')
  const pattern = svg('svg', { viewBox: '0 0 7 7', 'shape-rendering': 'crispEdges' })
  // Each row mirrors around its center, so the small glyph still reads at toolbar scale.
  let squares = ''
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 5; col++) {
      if (seed & (1 << (row * 3 + Math.min(col, 4 - col)))) squares += `M${col + 1} ${row + 1}h1v1h-1z`
    }
  }
  pattern.append(svg('path', { d: squares || 'M3 3h1v1h-1z', fill: `hsl(${seed % 360} 55% 64%)` }))
  node.append(pattern)
  const lookup = identity?.github
    ? { key: identity.github, request: { account: identity.github } }
    : commit && identity ? { key: `${commit.path}\0${seed}`, request: commit } : null
  if (lookup) {
    if (defer) {
      accounts.set(node, lookup)
      observer.observe(node)
    } else {
      void showProfile(node, lookup)
    }
  }
  return node
}

// DOM helpers: the panel builds every node with createElement, never innerHTML.

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

export function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  return node
}

/** A 16×16 stroked icon from one path. */
export function icon(d: string, cls = ''): SVGSVGElement {
  const node = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' })
  if (cls) node.setAttribute('class', cls)
  node.append(svg('path', { d }))
  return node
}

/** GitHub mark from Simple Icons (CC0). */
export function githubIcon(): SVGSVGElement {
  const node = svg('svg', { viewBox: '0 0 24 24', class: 'github-icon', 'aria-hidden': 'true' })
  node.append(svg('path', {
    d: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12'
  }))
  return node
}

export function currentBranchIcon(): SVGSVGElement {
  const node = svg('svg', { viewBox: '0 0 16 16', class: 'current-branch-icon', 'aria-hidden': 'true' })
  node.append(
    svg('circle', { cx: 8, cy: 8, r: 7, fill: '#176d46', stroke: '#68c890', 'stroke-width': 1 }),
    svg('path', { d: 'M4.5 8l2.25 2.25L11.5 5.5', fill: 'none', stroke: '#fff', 'stroke-width': 1.7 })
  )
  return node
}

export const ICONS = {
  close: 'M4 4l8 8M12 4l-8 8',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  fetch: 'M8 2.5v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10',
  pull: 'M8 2.5v9M4.5 8L8 11.5 11.5 8',
  push: 'M8 13.5v-9M4.5 8L8 4.5 11.5 8',
  stash: 'M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9.5h3',
  folder: 'M2 4h4.5l1.5 2H14v7H2z',
  terminal: 'M2 3h12v10H2zM4.7 6l2 2-2 2M8.5 10h3',
  warning: 'M8 2.5l6 11H2zM8 7v3M8 12h.01',
  check: 'M3.5 8.5l3 3 6-7',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.6 10.6L14 14',
  options: 'M2.5 4.5h11M4.5 8h7M6.5 11.5h3',
  branch: 'M5 2.5v11M11 6.5a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5zM11 6.5c0 3-6 2-6 5',
  remote: 'M4 10.5h8a2.5 2.5 0 0 0 .1-5 4 4 0 0 0-7.5-.5H4a2.75 2.75 0 0 0 0 5.5z',
  tag: 'M2.5 2.5h5l6 6-5 5-6-6zM5.2 5.2h.1',
  locate: 'M8 12.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM8 1v2.5M8 12.5V15M1 8h2.5M12.5 8H15',
  switch: 'M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13'
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
/** False when the system asks for reduced motion. */
export const moving = () => !reducedMotion.matches

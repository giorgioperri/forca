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

export const ICONS = {
  close: 'M4 4l8 8M12 4l-8 8',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  fetch: 'M8 2.5v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10',
  pull: 'M8 2.5v9M4.5 8L8 11.5 11.5 8',
  push: 'M8 13.5v-9M4.5 8L8 4.5 11.5 8',
  stash: 'M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9.5h3',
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

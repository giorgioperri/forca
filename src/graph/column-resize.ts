import { el } from './dom.ts'

interface Sizing {
  key: string
  label: string
  min: number
  max: number
  fraction: number
}

interface ResizeHandle {
  label: string
  controls: string
  width(): number
  bounds(): { min: number; max: number }
  resize(value: number): void
  reset(): void
  persist(): void
  /** A right-aligned column is resized from its left edge. */
  fromLeft?: boolean
}

function horizontalHandle(options: ResizeHandle) {
  const divider = el('div', 'column-splitter')
  divider.tabIndex = 0
  divider.setAttribute('role', 'separator')
  divider.setAttribute('aria-label', options.label)
  divider.setAttribute('aria-orientation', 'vertical')
  divider.setAttribute('aria-controls', options.controls)
  let drag: { pointer: number; startX: number; width: number } | null = null
  const direction = options.fromLeft ? -1 : 1

  function sync(): void {
    if (!divider.offsetWidth) return
    const { min, max } = options.bounds()
    const current = options.width()
    divider.setAttribute('aria-valuemin', String(min))
    divider.setAttribute('aria-valuemax', String(max))
    divider.setAttribute('aria-valuenow', String(current))
    divider.setAttribute('aria-valuetext', `${current} pixels`)
  }
  function resize(next: number): void {
    const { min, max } = options.bounds()
    options.resize(Math.round(Math.min(max, Math.max(min, next))))
    sync()
  }

  divider.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return
    event.preventDefault()
    divider.focus({ preventScroll: true })
    drag = { pointer: event.pointerId, startX: event.clientX, width: options.width() }
    divider.setPointerCapture(event.pointerId)
    divider.classList.add('dragging')
  })
  divider.addEventListener('pointermove', (event) => {
    if (event.pointerId === drag?.pointer) resize(drag.width + (event.clientX - drag.startX) * direction)
  })
  divider.addEventListener('lostpointercapture', (event) => {
    if (event.pointerId !== drag?.pointer) return
    drag = null
    divider.classList.remove('dragging')
    options.persist()
  })
  divider.addEventListener('keydown', (event) => {
    const { min, max } = options.bounds()
    const step = (event.shiftKey ? 48 : 16) * direction
    let next: number
    switch (event.key) {
      case 'ArrowLeft': next = options.width() - step; break
      case 'ArrowRight': next = options.width() + step; break
      case 'Home': next = min; break
      case 'End': next = max; break
      default: return
    }
    event.preventDefault()
    resize(next)
    options.persist()
  })
  divider.addEventListener('dblclick', () => {
    options.reset()
    sync()
    options.persist()
  })
  return { divider, sync }
}

/** A divider for a standalone left column such as a sidebar or file list. */
export function createColumnResize(container: HTMLElement, panel: HTMLElement, sizing: Sizing) {
  container.style.setProperty('--column-min', `${sizing.min}px`)
  container.style.setProperty('--column-max', `min(${sizing.max}px, ${sizing.fraction * 100}%)`)
  const property = '--column-width'
  try {
    const saved = localStorage.getItem(sizing.key)
    if (saved && /^\d+px$/.test(saved)) container.style.setProperty(property, saved)
  } catch {
    // Use the layout's default width.
  }
  const { divider, sync } = horizontalHandle({
    label: sizing.label,
    controls: panel.id,
    width: () => Math.round(panel.getBoundingClientRect().width),
    bounds: () => {
      const max = Math.min(sizing.max, Math.floor(container.clientWidth * sizing.fraction))
      return { min: Math.min(sizing.min, max), max }
    },
    resize: (width) => container.style.setProperty(property, `${width}px`),
    reset: () => container.style.removeProperty(property),
    persist: () => {
      try {
        const value = container.style.getPropertyValue(property)
        if (value) localStorage.setItem(sizing.key, value)
        else localStorage.removeItem(sizing.key)
      } catch {
        // The new width still applies until the panel reloads.
      }
    }
  })

  const observer = new ResizeObserver(sync)
  observer.observe(container)
  observer.observe(panel)
  return { divider, dispose: () => observer.disconnect() }
}

const HISTORY_COLUMNS = [
  { name: 'author', label: 'Author', min: 64, max: 320, defaultWidth: () => Math.max(80, Math.min(136, Math.round(innerWidth * 0.13))) },
  { name: 'hash', label: 'SHA', min: 56, max: 220, defaultWidth: () => 76 },
  { name: 'date', label: 'Date', min: 72, max: 260, defaultWidth: () => 96 }
] as const
const HISTORY_WIDTHS_KEY = 'forca.historyColumnWidths'
const RESERVED_HISTORY_WIDTH = 168 // Graph and subject, padding, and the gaps between the four columns.

/** Metadata columns share their widths with every row; the graph and subject use the remainder. */
export function initHistoryColumnResize(history: HTMLElement, header: HTMLElement, list: HTMLElement): void {
  type Name = (typeof HISTORY_COLUMNS)[number]['name']
  const preferred: Partial<Record<Name, number>> = {}
  const actual = new Map<Name, number>()
  const minimum = HISTORY_COLUMNS.reduce((sum, column) => sum + column.min, 0)
  try {
    const stored = JSON.parse(localStorage.getItem(HISTORY_WIDTHS_KEY) ?? '{}') as Partial<Record<Name, number>> | null
    for (const { name, min, max } of HISTORY_COLUMNS) {
      const value = stored?.[name]
      if (typeof value === 'number' && Number.isFinite(value)) preferred[name] = Math.max(min, Math.min(max, value))
    }
  } catch {
    // Invalid saved widths or unavailable storage: use the defaults.
  }

  const available = () => Math.max(minimum, list.clientWidth - RESERVED_HISTORY_WIDTH)
  function fit(): void {
    if (!header.offsetWidth) return
    const desired = HISTORY_COLUMNS.map((column) => preferred[column.name] ?? column.defaultWidth())
    const extra = desired.reduce((sum, width) => sum + width, 0) - minimum
    const scale = extra > 0 ? Math.min(1, (available() - minimum) / extra) : 1
    for (const [i, column] of HISTORY_COLUMNS.entries()) {
      const width = column.min + Math.floor((desired[i] - column.min) * scale)
      actual.set(column.name, width)
      history.style.setProperty(`--${column.name}-w`, `${width}px`)
    }
    handles.forEach(({ sync }) => sync())
  }
  const handles = HISTORY_COLUMNS.map((column) => {
    const { name, label, min, max } = column
    const handle = horizontalHandle({
      label: `Resize ${label} column`,
      controls: list.id,
      fromLeft: true,
      width: () => actual.get(name) ?? column.defaultWidth(),
      bounds: () => {
        const otherWidths = HISTORY_COLUMNS.reduce((sum, other) => other.name === name ? sum : sum + (actual.get(other.name) ?? other.min), 0)
        return { min, max: Math.max(min, Math.min(max, available() - otherWidths)) }
      },
      resize: (width) => {
        for (const [other, current] of actual) if (other !== name) preferred[other] = current
        preferred[name] = width
        fit()
      },
      reset: () => {
        delete preferred[name]
        fit()
      },
      persist: () => {
        try {
          localStorage.setItem(HISTORY_WIDTHS_KEY, JSON.stringify(preferred))
        } catch {
          // Keep the on-screen widths until the panel reloads.
        }
      }
    })
    handle.divider.classList.add('history-column-splitter')
    header.querySelector(`.${name}`)!.prepend(handle.divider)
    return handle
  })
  const observer = new ResizeObserver(fit)
  observer.observe(list)
  observer.observe(header)
}

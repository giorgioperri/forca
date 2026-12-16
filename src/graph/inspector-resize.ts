const SIZE_KEY = 'finline.inspectorRatio'
const DEFAULT_RATIO = 0.38
const MIN_INSPECTOR = 112
const MIN_HISTORY = 96
const KEY_STEP = 24

function readRatio(): number {
  try {
    const stored = Number(localStorage.getItem(SIZE_KEY))
    if (stored > 0 && stored < 1) return stored
  } catch {
    // Storage can be unavailable in the frame.
  }
  return DEFAULT_RATIO
}

/** Controls just the docked inspector; inline details keep their natural height. */
export function initInspectorResize(history: HTMLElement, columns: HTMLElement, divider: HTMLElement, details: HTMLElement): () => void {
  let ratio = readRatio()
  let drag: { pointer: number; y: number; height: number } | null = null

  function bounds(): { available: number; min: number; max: number } {
    const available = history.clientHeight - columns.offsetHeight - divider.offsetHeight
    const max = Math.max(0, available - MIN_HISTORY)
    return { available, min: Math.min(MIN_INSPECTOR, max), max }
  }

  function sync(): void {
    if (divider.hidden || history.hidden) return
    const { available, min, max } = bounds()
    if (available <= 0) return
    const height = Math.round(Math.min(max, Math.max(min, available * ratio)))
    history.style.setProperty('--inspector-height', `${height}px`)
    const percent = (size: number) => String(Math.round(size / available * 100))
    divider.setAttribute('aria-valuemin', percent(min))
    divider.setAttribute('aria-valuemax', percent(max))
    divider.setAttribute('aria-valuenow', percent(height))
  }

  function resize(height: number): void {
    const { available, min, max } = bounds()
    if (available <= 0 || max <= min) return
    ratio = Math.min(max, Math.max(min, height)) / available
    sync()
  }

  function persist(): void {
    try {
      localStorage.setItem(SIZE_KEY, String(ratio))
    } catch {
      // The size still applies to this instance of the panel.
    }
  }

  divider.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return
    event.preventDefault()
    divider.focus({ preventScroll: true })
    drag = { pointer: event.pointerId, y: event.clientY, height: details.offsetHeight }
    divider.setPointerCapture(event.pointerId)
    divider.classList.add('dragging')
  })
  divider.addEventListener('pointermove', (event) => {
    if (drag?.pointer === event.pointerId && !divider.hidden) resize(drag.height + drag.y - event.clientY)
  })
  divider.addEventListener('lostpointercapture', (event) => {
    if (drag?.pointer !== event.pointerId) return
    drag = null
    divider.classList.remove('dragging')
    persist()
  })
  divider.addEventListener('keydown', (event) => {
    const height = details.offsetHeight
    switch (event.key) {
      case 'ArrowUp': resize(height + KEY_STEP); break
      case 'ArrowDown': resize(height - KEY_STEP); break
      case 'Home': resize(bounds().min); break
      case 'End': resize(bounds().max); break
      default: return
    }
    event.preventDefault()
    persist()
  })
  divider.addEventListener('dblclick', () => {
    ratio = DEFAULT_RATIO
    sync()
    persist()
  })

  const observer = new ResizeObserver(sync)
  observer.observe(history)
  observer.observe(columns)
  return sync
}

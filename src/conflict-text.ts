export type ConflictPart = { text: string } | { ours: string; theirs: string; original: string; incomingLabel: string }

/** Split Git's normal, diff3, or zdiff3 markers without changing the surrounding bytes. */
export function splitConflictText(text: string, size: number): ConflictPart[] {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const start = '<'.repeat(size)
  const separator = '='.repeat(size)
  const base = '|'.repeat(size)
  const end = '>'.repeat(size)
  const lineText = (line: string) => line.replace(/\r?\n$/, '')
  const labelMarker = (line: string, marker: string) => line === marker || line.startsWith(`${marker} `)
  const parts: ConflictPart[] = []
  let plainStart = 0
  for (let i = 0; i < lines.length; i++) {
    if (!labelMarker(lineText(lines[i]), start)) continue
    let middle = i + 1
    let baseAt = -1
    while (middle < lines.length && lineText(lines[middle]) !== separator) {
      const line = lineText(lines[middle])
      if (labelMarker(line, start) || labelMarker(line, end)) break
      if (labelMarker(line, base)) baseAt = middle
      middle++
    }
    if (middle === lines.length || lineText(lines[middle]) !== separator) continue
    let finish = middle + 1
    while (finish < lines.length && !labelMarker(lineText(lines[finish]), end) && !labelMarker(lineText(lines[finish]), start)) finish++
    if (finish === lines.length || !labelMarker(lineText(lines[finish]), end)) continue
    if (plainStart < i) parts.push({ text: lines.slice(plainStart, i).join('') })
    parts.push({
      ours: lines.slice(i + 1, baseAt < 0 ? middle : baseAt).join(''),
      theirs: lines.slice(middle + 1, finish).join(''),
      original: lines.slice(i, finish + 1).join(''),
      incomingLabel: lineText(lines[finish]).slice(end.length).trim()
    })
    i = finish
    plainStart = finish + 1
  }
  if (plainStart < lines.length) parts.push({ text: lines.slice(plainStart).join('') })
  return parts
}

export function hasConflictMarkers(text: string, size: number): boolean {
  const markers = ['<', '>'].map((char) => char.repeat(size))
  return text.split(/\r?\n/).some((line) => markers.some((marker) => line === marker || line.startsWith(`${marker} `)))
}

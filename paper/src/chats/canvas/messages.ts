/**
 * Reads the A2UI messages of a ```skaz-canvas fence while it streams: one JSON value per line as
 * the agent writes them, or pretty-printed, or a list. Only complete values are read; the rest
 * waits for more text.
 */

/** The end of the JSON object or array that starts at `start`, or -1 when it isn't complete yet. */
function valueEnd(text: string, start: number) {
  let depth = 0
  let quoted = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '\\') {i++}
      else if (char === '"') {quoted = false}
      continue
    }
    if (char === '"') {quoted = true}
    else if (char === '{' || char === '[') {depth++}
    else if (char === '}' || char === ']') {
      depth--
      if (depth === 0) {return i + 1}
    }
  }
  return -1
}

/** The complete JSON values from `from` on and where reading stopped. Text that isn't JSON is skipped by line. */
export function readValues(text: string, from = 0): { values: Array<unknown>; next: number } {
  const values: Array<unknown> = []
  let at = from
  while (at < text.length) {
    const char = text[at] ?? ''
    if (/\s/u.test(char)) {at++; continue}
    if (char !== '{' && char !== '[') {
      const newline = text.indexOf('\n', at)
      if (newline < 0) {break}
      at = newline + 1
      continue
    }
    const end = valueEnd(text, at)
    if (end < 0) {break}
    try {
      const value: unknown = JSON.parse(text.slice(at, end))
      values.push(...(Array.isArray(value) ? value : [value]))
    } catch { /* a broken line is left out; the backend reports it when the fence closes */ }
    at = end
  }
  return { values, next: at }
}

/** The components the messages define. Anything but `updateComponents` (and `createSurface`) is ignored: a canvas only shows. */
export function componentsOf(values: ReadonlyArray<unknown>): Array<unknown> {
  const components: Array<unknown> = []
  for (const message of values) {
    if (!message || typeof message !== 'object') {continue}
    const update = (message as { updateComponents?: { components?: unknown } }).updateComponents
    if (update && Array.isArray(update.components)) {components.push(...(update.components as Array<unknown>))}
  }
  return components
}

const FENCE = /^[ \t]{0,12}(?:(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})?(`{3,})([^`]*)$/u
export type Piece = { kind: 'text'; text: string } | { kind: 'canvas'; body: string; closed: boolean }

/**
 * Text with its canvas fences cut out, in order. An unclosed fence runs to the end; the start of a
 * fence label that could still become `skaz-canvas` is held back so it never shows as code.
 */
export function splitCanvas(text: string): Array<Piece> {
  if (!text.includes('```')) {return [{ kind: 'text', text }]}
  const lines = text.split('\n')
  const pieces: Array<Piece> = []
  let prose: Array<string> = []
  const flush = () => {
    if (prose.length) {pieces.push({ kind: 'text', text: prose.join('\n') })}
    prose = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const open = FENCE.exec(line)
    const label = open?.[2]?.trim().toLowerCase() ?? ''
    const final = i === lines.length - 1
    if (open && final && label && 'skaz-canvas'.startsWith(label) && label !== 'skaz-canvas') {
      flush()
      pieces.push({ kind: 'canvas', body: '', closed: false })
      break
    }
    if (!open || label !== 'skaz-canvas') {prose.push(line); continue}
    const ticks = open[1] ?? '```'
    let end = i + 1
    while (end < lines.length) {
      const body = lines[end]?.trim() ?? ''
      if (body.startsWith(ticks) && /^`+$/u.test(body)) {break}
      end++
    }
    flush()
    const closed = end < lines.length
    pieces.push({ kind: 'canvas', body: lines.slice(i + 1, end).join('\n'), closed })
    i = end
  }
  flush()
  return pieces
}

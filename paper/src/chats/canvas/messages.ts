/**
 * Reads the A2UI messages of a ```skaz-canvas fence while it streams: one JSON value per line as
 * the agent writes them, or pretty-printed, or a list. Only complete values are read; the rest
 * waits for more text.
 */

export type DataUpdate = { path: string; value: unknown }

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

const MSG_KEYS = new Set(['createSurface', 'updateDataModel', 'updateComponents'])

function isMsgRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function repairClosingBrackets(line: string) {
  if (!line.startsWith('{')) {return null}
  const match = /[}\]]{2,}$/u.exec(line)
  if (!match) {return null}
  const prefix = line.slice(0, match.index)
  const stack: Array<string> = []
  let inStr = false
  let escape = false
  for (const ch of prefix) {
    if (inStr) {
      if (escape) {escape = false}
      else if (ch === '\\') {escape = true}
      else if (ch === '"') {inStr = false}
      continue
    }
    if (ch === '"') {inStr = true}
    else if (ch === '{' || ch === '[') {stack.push(ch)}
    else if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '['
      if (!stack.length || stack.at(-1) !== expected) {return null}
      stack.pop()
    }
  }
  if (inStr || stack.length < 1 || stack.length > 12 || Math.abs(stack.length - match[0].length) > 2) {return null}
  const closing = stack.reverse().map(c => (c === '{' ? '}' : ']')).join('')
  try {
    const parsed: unknown = JSON.parse(prefix + closing)
    if (!isMsgRecord(parsed)) {return null}
    const keys = Object.keys(parsed).filter(k => k !== 'version')
    if (!keys.length || !keys.every(k => MSG_KEYS.has(k))) {return null}
    return parsed
  } catch {
    return null
  }
}

/** The complete JSON values from `from` on and where reading stopped. Text that isn't JSON is skipped by line. */
export function readValues(text: string, from = 0) {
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
    const nl = text.indexOf('\n', at)
    const end = valueEnd(text, at)
    if (end < 0) {
      if (nl >= 0) {
        const repaired = repairClosingBrackets(text.slice(at, nl).trim())
        if (repaired) {
          values.push(repaired)
          at = nl + 1
          continue
        }
      }
      break
    }
    try {
      const value: unknown = JSON.parse(text.slice(at, end))
      if (Array.isArray(value)) {values.push(...value)}
      else {values.push(value)}
      at = end
    } catch {
      const repaired = nl >= 0 ? repairClosingBrackets(text.slice(at, nl).trim()) : null
      if (repaired) {
        values.push(repaired)
        at = nl + 1
      } else {
        at = end
      }
    }
  }
  return { values, next: at }
}

/** Index immediately after `[` for `"<key>": [` outside string literals, or -1 if not found. */
function findKeyArray(text: string, key: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') {continue}
    const start = i + 1
    let end = start
    while (end < text.length) {
      const ch = text[end]
      if (ch === '\\') {end += 2; continue}
      if (ch === '"') {break}
      end++
    }
    if (end >= text.length) {return -1}
    i = end
    if (text.slice(start, end) !== key) {continue}
    let k = end + 1
    while (k < text.length && /\s/u.test(text[k] ?? '')) {k++}
    if (text[k] !== ':') {continue}
    k++
    while (k < text.length && /\s/u.test(text[k] ?? '')) {k++}
    if (text[k] === '[') {return k + 1}
  }
  return -1
}

/**
 * Extracts already-balanced components from an unclosed `updateComponents` line so completed blocks
 * appear smoothly stage-by-stage while partial components wait without flicker.
 */
export function readStreamingPreview(text: string, from = 0): Array<unknown> {
  const tail = text.slice(from)
  const compPos = findKeyArray(tail, 'components')
  if (compPos < 0) {return []}
  const out: Array<unknown> = []
  let at = compPos
  while (at < tail.length) {
    const ch = tail[at] ?? ''
    if (/\s/u.test(ch) || ch === ',') {at++; continue}
    if (ch === ']' || ch !== '{') {break}
    const end = valueEnd(tail, at)
    if (end < 0) {break}
    try {
      const item: unknown = JSON.parse(tail.slice(at, end))
      if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as { id?: unknown }).id === 'string') {
        out.push(item)
      }
    } catch { /* wait for the closing line */ }
    at = end
  }
  return out
}

/** The components the messages define. */
export function componentsOf(values: ReadonlyArray<unknown>): Array<unknown> {
  const components: Array<unknown> = []
  for (const message of values) {
    if (!message || typeof message !== 'object') {continue}
    const update = (message as { updateComponents?: { components?: unknown } }).updateComponents
    if (update && Array.isArray(update.components)) {components.push(...(update.components as Array<unknown>))}
  }
  return components
}

/** Data model updates from `createSurface.dataModel` and `updateDataModel` messages. */
export function dataUpdatesOf(values: ReadonlyArray<unknown>): Array<DataUpdate> {
  const updates: Array<DataUpdate> = []
  for (const message of values) {
    if (!message || typeof message !== 'object') {continue}
    const msg = message as {
      createSurface?: { dataModel?: unknown }
      updateDataModel?: { path?: unknown; value?: unknown }
    }
    if (msg.createSurface && typeof msg.createSurface === 'object' && msg.createSurface.dataModel &&
      typeof msg.createSurface.dataModel === 'object' && !Array.isArray(msg.createSurface.dataModel)) {
      updates.push({ path: '/', value: msg.createSurface.dataModel })
    }
    if (msg.updateDataModel && typeof msg.updateDataModel === 'object' && 'value' in msg.updateDataModel) {
      const path = typeof msg.updateDataModel.path === 'string' && msg.updateDataModel.path ? msg.updateDataModel.path : '/'
      if (path.startsWith('/') && !path.includes('__proto__') && !path.includes('constructor') && !path.includes('prototype')) {
        updates.push({ path, value: msg.updateDataModel.value })
      }
    }
  }
  return updates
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

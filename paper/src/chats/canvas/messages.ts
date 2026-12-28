/**
 * Reads the A2UI messages of a ```skaz-canvas fence while it streams: one JSON value per line as
 * the agent writes them, or pretty-printed, or a list. Only complete values are read; the rest
 * waits for more text.
 */

import { answerFence } from '../../../../frontend/src/api/bbFences'
import { diagramFence } from '../../shared/diagramHeader'
import type { KbAnswerBlockPart, KbCanvasBlock, KbJsonValue, KbMessagePart } from '../../types'

export type DataUpdate = { path: string; value: KbJsonValue }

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

export type JsonObj = NonNullable<KbCanvasBlock['data_model']>

export function isMsgRecord(value: unknown): value is JsonObj {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const COMPONENTS_HEAD = /^\{\s*"updateComponents"\s*:\s*\{\s*"components"\s*:\s*\[/u
const COMPONENT_SEP = /,\s*\{\s*"id"\s*:/uy

function balanceComponent(raw: string): JsonObj | null {
  const stack: Array<string> = []
  let out = ''
  let inStr = false
  let escape = false
  let dropped = 0
  for (const ch of raw) {
    if (inStr) {
      out += ch
      if (escape) {escape = false}
      else if (ch === '\\') {escape = true}
      else if (ch === '"') {inStr = false}
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
    } else if (ch === '{' || ch === '[') {
      stack.push(ch)
      out += ch
    } else if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '['
      if (!stack.length) {
        if (dropped >= 2) {return null}
        dropped++
        continue
      }
      if (stack.at(-1) !== expected) {return null}
      stack.pop()
      out += ch
    } else {
      out += ch
    }
  }
  if (inStr || stack.length > 2) {return null}
  if (stack.length) {
    out += stack.reverse().map(c => (c === '{' ? '}' : ']')).join('')
  }
  try {
    const parsed: unknown = JSON.parse(out)
    if (isMsgRecord(parsed) && typeof parsed.id === 'string' && typeof parsed.component === 'string') {
      return parsed
    }
    return null
  } catch {
    return null
  }
}

function repairComponentsLine(line: string): JsonObj | null {
  const head = COMPONENTS_HEAD.exec(line)
  // Only fix a brace miscount between components if the envelope is complete.
  // A truncated last component must not disappear from the result unnoticed.
  if (!head || !/\]\s*\}\s*\}\s*$/u.test(line)) {return null}
  const body = line.slice(head[0].length).trim()
  if (!body.startsWith('{')) {return null}
  const starts: Array<number> = [0]
  let inStr = false
  let escape = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (inStr) {
      if (escape) {escape = false}
      else if (ch === '\\') {escape = true}
      else if (ch === '"') {inStr = false}
      continue
    }
    if (ch === '"') {inStr = true; continue}
    if (ch === ',') {
      COMPONENT_SEP.lastIndex = i
      const sep = COMPONENT_SEP.exec(body)
      if (sep) {
        const braceIdx = body.indexOf('{', i + 1)
        if (braceIdx > i) {starts.push(braceIdx)}
        i += sep[0].length - 1
      }
    }
  }
  const recovered: Array<JsonObj> = []
  for (let idx = 0; idx < starts.length; idx++) {
    const start = starts[idx] ?? 0
    const stop = starts[idx + 1] ?? body.length
    let chunk = body.slice(start, stop).trimEnd()
    if (idx + 1 < starts.length) {
      chunk = chunk.replace(/,\s*$/u, '').trimEnd()
    } else {
      chunk = chunk.replace(/\]\s*\}\s*\}\s*$/u, '').trimEnd()
    }
    const item = balanceComponent(chunk)
    if (!item) {return null}
    recovered.push(item)
  }
  return recovered.length ? { updateComponents: { components: recovered } } : null
}

function repairClosingBrackets(line: string): JsonObj | null {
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
    if (keys.length !== 1 || !keys.every(k => MSG_KEYS.has(k))) {return null}
    return parsed
  } catch {
    return null
  }
}

const NEXT_RECORD = /\s*\{\s*"(?:version|createSurface|updateDataModel|updateComponents)"\s*:/uy

/** Prefer a complete value (including pretty JSON). Only repair at a record boundary:
 * the next JSONL message or the closing fence, which consumes the final newline. */
export function readValues(text: string, from = 0, closed = false) {
  const values: Array<unknown> = []
  let skipped = 0
  let prose = false
  let at = from
  while (at < text.length) {
    const char = text[at] ?? ''
    if (/\s/u.test(char)) {at++; continue}
    if (char !== '{' && char !== '[') {
      const newline = text.indexOf('\n', at)
      if (newline < 0) {break}
      if (!text.slice(text.lastIndexOf('\n',at - 1) + 1, at).trim()) {prose = true}
      skipped++
      at = newline + 1
      continue
    }
    const end = valueEnd(text, at)
    if (end >= 0) {
      try {
        const value: unknown = JSON.parse(text.slice(at, end))
        if (Array.isArray(value)) {
          for (const item of value) {values.push(item)}
        } else {
          values.push(value)
        }
        at = end
        continue
      } catch {
        // An extra brace may make valueEnd stop in the middle of a record.
        // Do not commit that prefix to the reader while it can still grow.
      }
    }
    const nl = text.indexOf('\n', at)
    if (nl < 0 && !closed) {break}
    const rawLine = text.slice(at, nl < 0 ? text.length : nl).trim()
    // An object following a colon, comma or opening bracket may be part of
    // the same pretty-printed value, even when it starts with "version".
    NEXT_RECORD.lastIndex = nl + 1
    const more = nl >= 0 && char === '{' && !/[{[:,]$/u.test(rawLine) && NEXT_RECORD.test(text)
    if (!closed && end < 0 && !more) {break}
    const repaired = repairClosingBrackets(rawLine) ?? repairComponentsLine(rawLine)
    if (repaired) {
      values.push(repaired)
      at = nl < 0 ? text.length : nl + 1
    } else if (more) {
      skipped++
      at = nl + 1
    } else if (end >= 0) {
      skipped++
      at = end
    } else {
      break
    }
  }
  return { values, next: at, skipped, prose }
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
    if (!isMsgRecord(message)) {continue}
    const {createSurface, updateDataModel} = message
    if (isMsgRecord(createSurface) && isMsgRecord(createSurface.dataModel)) {
      updates.push({path:'/', value:createSurface.dataModel})
    }
    if (isMsgRecord(updateDataModel) && updateDataModel.value !== undefined) {
      const {path = '/', value} = updateDataModel
      if (typeof path === 'string' && path.startsWith('/') && !path.split('/').some(key => ['__proto__','constructor','prototype','..'].includes(key))) {
        updates.push({path, value})
      }
    }
  }
  return updates
}

export type Piece = { kind: 'text'; text: string } | { kind: 'canvas'; body: string; closed: boolean }
type Stage = 'writing' | 'stopped' | 'done'

// Only a tentative JSON object of a known block type is masked once its
// fence closes. Ordinary examples (including JSON Schema) remain code.
const blockKinds = new Set<string>([
  'compare','pros_cons','verdict','timeline','steps','cause_chain','definition','concept_cards',
  'hierarchy','glossary','key_numbers','chart','quote','disagreement','action_items','line_chart',
  'formula','data_table','page_region','moment','self_check','gaps','canvas',
] satisfies Array<NonNullable<KbAnswerBlockPart['block']>['kind']>)

function pendingBlock(body:string, closed:boolean, stage:Stage) {
  if (!closed && stage !== 'done') {return true}
  try {
    const data:unknown = JSON.parse(body)
    const type = isMsgRecord(data) ? data.type : undefined
    return type === 'self_check' || (stage !== 'done' && typeof type === 'string' && blockKinds.has(type))
  } catch {
    // A cut-off answer may contain the solution before the JSON is complete.
    return /"type"\s*:\s*"self_check"/u.test(body) || (stage !== 'done' &&
      [...body.matchAll(/"type"\s*:\s*"([^"]+)"/gu)].some(match => blockKinds.has(match[1] ?? '')))
  }
}

/** Match StreamParser in chats/parsing.py. An ordinary fence shields its entire
 * example, even if it contains shorter fences, quotes or SKAZ source syntax. */
function scan(text: string, stage: Stage) {
  const lines = text.split('\n')
  const pieces: Array<Piece> = []
  let unfinished = false
  let prose: Array<string> = []
  function flush() {
    if (prose.length) {pieces.push({ kind:'text', text:prose.join('\n') })}
    prose = []
  }
  for (let i = 0; i < lines.length; i++) {
    const fence = answerFence(lines,i)
    if (!fence) {prose.push(lines[i] ?? '');continue}
    const {prefix,label,closed,canvas,explicit,possible,end,suffix,body} = fence
    const first = body.trimStart().split('\n',1)[0] ?? ''
    const tentative = possible && first.startsWith('{') && pendingBlock(body,closed,stage)
    unfinished = !closed
    if (prefix && (canvas || explicit)) {prose.push(prefix)}
    if (canvas) {
      flush()
      pieces.push({ kind:'canvas', body, closed })
    } else if (explicit || tentative) {
      prose.push('',stage === 'writing' ? 'Preparing block…' : 'Block unavailable','')
    } else if (stage === 'writing' && diagramFence(label,first)) {
      prose.push('','Preparing diagram…','')
    } else {
      for (; i <= end && i < lines.length; i++) {prose.push(lines[i] ?? '')}
      i--
      continue
    }
    if (suffix) {prose.push(suffix)}
    i = end
  }
  flush()
  return {pieces,unfinished}
}

export function splitCanvas(text: string, stage: Stage = 'done'): Array<Piece> {
  return text.includes('```') || text.includes('~~~') ? scan(text,stage).pieces : [{kind:'text',text}]
}

/** Projection may split one Markdown fence across text parts. Keep part
 * offsets intact for tool and fragment boundaries. */
export function joinedParts(parts:Array<KbMessagePart>, starts:Set<number>) {
  const joined = [...parts]
  let first = -1
  for (const [index,part] of parts.entries()) {
    if (part.type !== 'text') {first = -1;continue}
    const prior = joined[first]
    if (prior?.type === 'text' && (!starts.has(index) || continuesFence(prior.text,part.text))) {
      joined[first] = {...prior,text:prior.text + part.text}
      joined[index] = {...part,text:''}
    } else {first = index}
  }
  return joined
}

export function continuesFence(text:string, next:string) {
  // A delta may end in the quote or list prefix, before even the first tick.
  const tail = text.slice(text.lastIndexOf('\n') + 1)
  const prefix = tail.length > 0 && /^(?:[ \t]{0,12}>)*[ \t]{0,12}(?:(?:[-+*]|\d{1,9}[.)]?)[ \t]{0,4})?(?:`{1,2}|~{1,2})?$/u.test(tail)
  return (prefix && /^[ \t>]*(?:[`~+*\d-]|$)/u.test(next)) ||
    ((text.includes('```') || text.includes('~~~')) && scan(text,'done').unfinished)
}

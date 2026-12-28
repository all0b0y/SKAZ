const FENCE = /^((?:[ \t]{0,12}>)*)[ \t]{0,12}(?:(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})?(`{3,}|~{3,})([^`]*)$/u
const KNOWLEDGE_PREFIX = /^[ \t]{0,12}⟦knowledge⟧(?=[ \t]*(?:`{3,}|~{3,}))/u

/** The server uses the same fence and quote boundaries in chats/parsing.py.
 * Closing references are prose. Inside a code example even a source token is literal. */
export function answerFence(lines: ReadonlyArray<string>, i: number) {
  const line = lines[i] ?? ''
  const prefix = KNOWLEDGE_PREFIX.exec(line)?.[0]
  const open = FENCE.exec(prefix ? line.slice(prefix.length) : line)
  const ticks = open?.[2]
  if (!ticks) {return}
  const label = open[3]?.trim().toLowerCase() ?? ''
  const partial = i === lines.length - 1 && label && 'skaz-canvas'.startsWith(label)
  const canvas = partial || label === 'skaz-canvas'
  const explicit = !prefix && (label === 'skaz-block' || label === 'skaz-connection')
  const possible = !prefix && (!label || label === 'json')
  const depth = open[1]?.split('>').length ?? 1
  const quote = new RegExp(String.raw`^(?:[ \t]{0,12}>){${depth - 1}}[ \t]?`, 'u')
  const unquote = (s:string) => depth > 1 ? s.replace(quote,'') : s
  let end = i + 1
  let suffix = ''
  while (end < lines.length) {
    const raw = lines[end] ?? ''
    const close = /^[ \t]{0,12}(`{3,}|~{3,})[ \t]*((?:(?:⟦[^⟦⟧\r\n]*⟧|\u2E28[\uE000-\uF8FE]\u2E29)[ \t]*)*)\r?$/u.exec(unquote(raw))
    if (close?.[1]?.startsWith(ticks) && (depth === 1 || quote.test(raw)) &&
        (!close[2] || canvas || explicit || possible)) {
      suffix = close[2] ?? ''
      break
    }
    end++
  }
  const closed = end < lines.length
  const body = lines.slice(i + 1,end).map(unquote).join('\n')
  return {prefix,label,closed,canvas,explicit,possible,end,suffix,body}
}

/** Only closed paragraphs can be projected while a native fragment grows. */
export function finishedProse(text: string, settled: boolean) {
  const lines = text.split('\n')
  let end = 0
  for (let i = 0; i < lines.length; i++) {
    const fence = answerFence(lines, i)
    if (fence) {
      if (!fence.closed) {break}
      i = fence.end
    } else if (!lines[i]?.trim()) {end = i}
    if (i === lines.length - 1 && settled) {end = lines.length}
  }
  return lines.slice(0,end).join('\n')
}

/** Preserve UTF-16 offsets so a lookup can splice the original text without changing examples. */
export function citationProse(text: string) {
  if (!text.includes('```') && !text.includes('~~~')) {return text}
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const fence = answerFence(lines, i)
    if (!fence) {continue}
    for (let n = i; n <= fence.end && n < lines.length; n++) {
      const suffix = n === fence.end ? fence.suffix : ''
      const line = lines[n] ?? ''
      lines[n] = suffix.padStart(line.length, ' ')
    }
    i = fence.end
  }
  return lines.join('\n')
}

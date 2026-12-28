/** Repair requests are visible in the field. A broken quiz cannot be answered yet. */
export function questionForRepair(raw: string) {
  try {
    const data: unknown = JSON.parse(raw)
    if (data && typeof data === 'object') {
      return JSON.stringify(data, ['type','kind','title','question','options','cite'])
    }
  } catch { /* A truncated solution must not be copied as plain text. */ }
  return '[Incomplete question data omitted]'
}

/** Limit the complete insertion, including the notice, without splitting a surrogate pair. */
export function repairText(request: string, raw: string, ru = false) {
  const text = request + '\n' + raw + '\n'
  if (text.length <= 4000) {return text}
  const note = ru ? '\n[Данные обрезаны]\n' : '\n[Data truncated]\n'
  return text.slice(0, 4000 - note.length).replace(/[\uD800-\uDBFF]$/u, '') + note
}

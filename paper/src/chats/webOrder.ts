import type { BbProductInteraction } from '../types'

type WebStep = {
  name?: string; id?: string | null; note?: string; recordId?: string
  requestId?: string; originChatId?: string; startedAt?: number; completedAt?: number
}

// SKAZ lists decisions newest first. BB lists tool calls in invocation order.
// Only move the display row within this turn. Approval authority stays in the
// product store and is never inferred from a query or a timestamp.
export function orderWebSteps<T extends WebStep>(steps: Array<T>, product: ReadonlyArray<BbProductInteraction>) {
  const records = product.filter(item => item.kind === 'web_search' && item.status !== 'pending' && item.webSearch)
  if (!records.length) {return steps}
  const rows = new Map(steps.flatMap(step => step.recordId ? [[step.recordId,step] as const] : []))
  const calls = new Set(steps.filter(step => step.name === 'skaz_web_search' || step.name === 'skaz_science_search'))
  const placed = new Map<T,T>()
  const moved = new Set<T>()
  // Reserve explicit IDs before matching older browser records without an ID.
  records.sort((a,b) => Number(!!b.webSearch?.call_id) - Number(!!a.webSearch?.call_id))
  for (const item of records) {
    const row = rows.get(item.id)
    const search = item.webSearch
    if (!row || !search) {continue}
    const name = search.science ? 'skaz_science_search' : 'skaz_web_search'
    const {requestedAt,decidedAt,call_id:callId} = search
    const at = requestedAt ?? decidedAt
    const candidates = [...calls].filter(call => {
      if (call.name !== name || call.originChatId !== item.originChatId ||
          (item.requestId && call.requestId && call.requestId !== item.requestId)) {return false}
      if (callId) {return call.id === callId}
      if (at === undefined) {return true}
      // The SKAZ store truncates its UTC timestamps to whole seconds.
      return (call.startedAt === undefined || call.startedAt < at + 1000) &&
        (call.completedAt === undefined || call.completedAt >= (decidedAt ?? at))
    })
    const query = search.browser || search.science ? search.query.replace(/^\[[^\]]+\]\s*/u,'') : search.query
    const exact = candidates.filter(call => call.note?.trim() === query.trim())
    const matches = !callId && exact.length ? exact : candidates
    const call = matches[0]
    // A repeated query, a parallel call or a missing page must never attach a
    // decision to an arbitrary neighbour. Keep unmatched decisions separate.
    if (!call || matches.length !== 1 || (!callId && !exact.length &&
      (at === undefined || call.startedAt === undefined || call.completedAt === undefined))) {continue}
    calls.delete(call)
    placed.set(call,row)
    moved.add(row)
  }
  if (!placed.size) {return steps}
  return steps.flatMap(step => {
    const decision = placed.get(step)
    return decision ? [decision,step] : moved.has(step) ? [] : [step]
  })
}

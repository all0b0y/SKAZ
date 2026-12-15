import { useMemo } from 'react'
import type { Turn } from '../chats/model'
import { get, go, useData } from '../core'
import type { KbFunnelCandidates, KbSearch } from '../types'
import type { Recent } from './data'

type ChatSearch = Recent & Pick<KbSearch,'found'|'stop_reason'|'created_at'> & {
  chat_title: string | null; chat_id: string; search_id: string | null
}
type Papers = Pick<ChatSearch,'id'|'found'>
const count = (n:number) => n === 1 ? '1 paper' : n + ' papers'

async function chatSearches(query:{chat_id?:string; run_id?:string; pending_only?:boolean}) {
  const items:Array<ChatSearch> = []
  let after_id:string | undefined
  do {
    const page: {items:Array<ChatSearch>; next_id:string|null} = await get('/kb/paper/explore/searches',
      {...query, chat_only:true, after_id, limit:100})
    items.push(...page.items.filter(row => row.found > 0))
    after_id = page.next_id ?? undefined
  } while (after_id)
  return items
}

// A chat can have several science searches, and earlier turns may be loaded later.
// Search creation is timestamped between the initiating question and the next one.
export function byTurn(turns:Array<Turn>, searches:Array<ChatSearch>) {
  const result = new Map<string,Array<Papers>>()
  if (!searches.length) {return result}
  const starts = turns.map(turn => Date.parse(turn.question?.created_at ?? turn.answers[0]?.created_at ?? ''))
  for (const search of searches) {
    if (!search.search_id) {continue}
    const at = Date.parse(search.created_at)
    let index = starts.length - 1
    while (index >= 0) {
      const start = starts[index]
      if (start !== undefined && start <= at) {break}
      index--
    }
    const turn = turns[index]
    if (!turn) {continue}
    const rows = result.get(turn.id) ?? []
    rows.push(search)
    result.set(turn.id,rows)
  }
  return result
}

export function useChatPapers(chatId:string, turns:Array<Turn>, science:boolean, answering:boolean) {
  const hasSearch = science || turns.some(turn => turn.answers.some(message =>
    message.parts.some(part => part.type === 'tool' && part.name.endsWith('science_search'))))
  const last = turns.at(-1)?.id
  const searches = useData(hasSearch ? 'explore:papers:' + chatId + ':' + last + ':' + answering : null,
    () => chatSearches({chat_id:chatId}))
  return useMemo(()=>byTurn(turns, searches.data ?? []), [turns, searches.data])
}

export function ChatPapers({papers}:{papers:Array<Papers>}) {
  return papers.map(row => <div className="x-note" key={row.id}><div className="x-note__l">
    <span className="x-note__k">Explore</span><span>{count(row.found)} found for this chat</span>
    <button type="button" className="b54-more" onClick={()=>go('explore',{tab:'chat',run:row.id})}>Open in Explore</button>
  </div></div>)
}

export function usePaperChecks(run?:string) {
  return useData('explore:checks:' + (run || 'pending'), () =>
    chatSearches(run ? {run_id:run} : {pending_only:true}))
}

export function PaperCheck({row, opened, disabled, check}:{
  row:ChatSearch; opened:boolean; disabled:boolean; check:()=>void
}) {
  const list = useData(opened ? 'explore:candidates:' + row.id : null, async () => {
    const titles:Array<string> = []
    let cursor:string|undefined
    do {
      const page:KbFunnelCandidates = await get('/kb/explore/runs/' + row.id + '/candidates',{cursor,limit:100})
      titles.push(...page.items.map(item => item.work.title))
      cursor = page.next_cursor ?? undefined
    } while (cursor)
    return titles
  })
  const paused = row.state === 'paused'
  return <div className="x-note"><div className="x-note__l">
    <span className="x-note__k">Chat</span><span>“{row.chat_title || row.query}”: {count(row.found)} {paused
      ? (row.found === 1 ? 'waits' : 'wait') + ' for a check' : 'found for this chat'}</span>
    {paused && <button type="button" className="btn line sm" disabled={disabled || !row.checkpoint_id}
      onClick={check}>Check now</button>}
  </div>
    {list.error && <button type="button" className="btn ghost sm" onClick={list.reload}>Retry loading papers</button>}
    {list.data && <ul className="x-note__list">{list.data.map((title,i) => <li key={i}>{title}</li>)}</ul>}
  </div>
}

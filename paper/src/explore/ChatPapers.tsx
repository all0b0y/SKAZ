import { useEffect, useMemo, useState } from 'react'
import type { Turn } from '../chats/model'
import { get, go, useData } from '../core'
import { AnimalLoader } from '../shared/AnimalLoader'
import type { KbDecisions, KbFunnelCandidates, KbScienceWork, KbSearch } from '../types'
import { ArticleDetail } from './ArticleDetail'
import './chatPapers.css'
import type { DecisionChoice, Recent } from './data'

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

type Check = (choice?:DecisionChoice)=>void

export function CheckActions({disabled, checking, check}:{disabled:boolean; checking:boolean; check:Check}) {
  const options = useData('decisions', () => get<KbDecisions>('/kb/decisions'))
  const value = options.data
  const local = value?.local
  const ready = local?.state === 'ready' || local?.state === 'running'
  const downloading = local?.state === 'downloading'
  useEffect(() => {
    if (!downloading && !(checking && !ready)) {return}
    const timer = setTimeout(options.reload,1500)
    return () => clearTimeout(timer)
  },[checking,ready,downloading,options.reload,value])
  if (checking) {
    return <span role="status"><AnimalLoader size="inline"/> {downloading ? 'Downloading local model' +
      (local.progress === null ? '…' : ' · ' + Math.round(local.progress * 100) + '%') : 'Checking papers…'}</span>
  }
  if (options.error) {
    return <button type="button" className="btn ghost sm" onClick={options.reload}>Retry loading models</button>
  }
  if (!value || !local) {return <span role="status"><AnimalLoader size="inline"/> Loading models…</span>}
  if ((value.provider === 'local' && ready) || value.provider === 'subscription' ||
    (value.provider === 'openrouter_jev' && value.openrouter_key && value.cloud_consent)) {
    return <button type="button" className="btn line sm" disabled={disabled} onClick={()=>check()}>Check now</button>
  }
  const size = local.total_bytes || local.required_bytes
  return <div className="x-check__choice">
    <div className="x-check__options">
      <button type="button" className="btn line sm" disabled={disabled} onClick={()=>check('download_local')}>
        {ready || downloading ? 'Use local model' : 'Download local model' + (size ? ' · ' + (size / 1e9).toFixed(1) + ' GB' : '')}
      </button>
      <button type="button" className="btn line sm" disabled={disabled || !value.openrouter_key}
        onClick={()=>check('openrouter_jev')}>OpenRouter · Paid</button>
    </div>
    <p>{local.state === 'failed' && local.message ? local.message + ' ' : ''}
      {value.openrouter_key ? 'OpenRouter receives paper and wiki excerpts.' : 'OpenRouter requires a key.'}
      {' '}Your choice becomes the default. Your agent also compares papers with your wiki and may incur charges.</p>
  </div>
}

export function PaperCheck({row, opened, disabled, checking = false, check}:{
  row:ChatSearch; opened:boolean; disabled:boolean; checking?:boolean; check:Check
}) {
  const [expanded, expand] = useState(false)
  const [selected, select] = useState<string>()
  const list = useData(opened ? 'explore:candidates:' + row.id : null, async () => {
    const papers:Array<KbScienceWork> = []
    let cursor:string|undefined
    do {
      const page:KbFunnelCandidates = await get('/kb/explore/runs/' + row.id + '/candidates',{cursor,limit:100})
      papers.push(...page.items.map(item => item.work))
      cursor = page.next_cursor ?? undefined
    } while (cursor)
    return papers
  })
  const paused = row.state === 'paused' && !checking
  const label = '“' + (row.chat_title || row.query) + '”: ' + count(row.found) + (paused
    ? (row.found === 1 ? ' waits' : ' wait') + ' for a check' : row.state === 'done' ? ' checked' : ' found for this chat')
  return <div className="x-note x-check">
    <div className="x-note__l">
      <span className="x-note__k">Chat</span><span className="x-check__title" title={label}>{label}</span>
      {list.data && list.data.length > 3 && <button type="button" className="b54-more" aria-expanded={expanded}
        onClick={()=>{expand(!expanded); select(undefined)}}>{expanded ? 'Show less' : 'Show all ' + list.data.length}</button>}
    </div>
    {(paused || checking) && <div className="x-check__actions"><CheckActions checking={checking}
      disabled={disabled || !row.checkpoint_id || row.checkpoint_revision === null} check={check}/></div>}
    {opened && !checking && !list.data && !list.error && <AnimalLoader size="panel" label="Loading papers…"/>}
    {list.error && <button type="button" className="btn ghost sm" onClick={list.reload}>Retry loading papers</button>}
    {list.data && <ul className="x-note__list">{(expanded ? list.data : list.data.slice(0,3)).map(work => {
      const open = selected === work.id
      return <li key={work.id}>
        <button type="button" className="x-check__paper" aria-expanded={open} title={work.title}
          onClick={()=>select(open ? undefined : work.id)}>{work.title}</button>
        {open && <ArticleDetail work={work} id={work.id}/>}
      </li>
    })}</ul>}
  </div>
}

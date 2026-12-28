import { useRef, useState } from 'react'
import { get, invalidate, Popover, send, useData } from '../core'
import type { BbProductInteraction, BbSearchRules, KbChatSearchRules } from '../types'
import { chatPath } from './model'
import { ru } from './workLabels'

function Sites({label, sites}: {label:string; sites:ReadonlyArray<string>}) {
  const [anchor, show] = useState<HTMLElement>()
  const more = sites.length - 3
  return <>{label}: {sites.slice(0, 3).join(', ')}
    {more > 0 && <> <button type="button" className="x-note__a" aria-expanded={!!anchor}
      onClick={e => show(e.currentTarget)}>{ru() ? 'Ещё ' + more : more + ' more'}</button></>}
    {anchor && <Popover anchor={anchor} label={label} onClose={() => show(undefined)}>
      {sites.map((site, i) => <div className="t-meta" style={{overflowWrap:'anywhere'}} key={i}>{site}</div>)}
    </Popover>}
  </>
}

export function WebRules({rules}: {rules:BbSearchRules}) {
  const russian = ru()
  const lists = [
    {label:russian ? 'Только' : 'Only', sites:rules.only},
    {label:russian ? 'Никогда' : 'Never', sites:rules.never},
    {label:russian ? 'Сначала' : 'Prefer', sites:rules.prefer},
  ].filter(row => row.sites.length)
  if (!lists.length && !rules.only_empty && !rules.everywhere_once) {return null}
  return <small className="perm__note">
    {lists.map(row => <span key={row.label}><Sites {...row}/> · </span>)}
    {rules.only_empty && (russian ? 'Список разрешённых сайтов пуст · ' : 'Allowed list is empty · ')}
    {rules.everywhere_once && (russian ? 'Один поиск без списка · ' : 'Allowed list lifted once · ')}
    {rules.origin === 'settings' ? (russian ? 'из настроек' : 'from Settings') : (russian ? 'из этого чата' : 'from this chat')}
  </small>
}

export function HiddenSites({searches}: {searches:ReadonlyArray<BbProductInteraction>}) {
  const [anchor, show] = useState<HTMLElement>()
  const sites = new Map<string,number>()
  let total = 0
  for (const item of searches) {
    for (const {site, count} of item.webSearch?.hidden ?? []) {
      total += count
      sites.set(site, (sites.get(site) ?? 0) + count)
    }
  }
  if (!total || !Number.isSafeInteger(total)) {return null}
  const label = ru() ? 'Скрыто правилами поиска' : 'hidden by your rules'
  return <>
    <button type="button" className="x-note__a" aria-expanded={!!anchor}
      onClick={e => show(e.currentTarget)}>{total} {label}</button>
    {anchor && <Popover anchor={anchor} label={label} onClose={() => show(undefined)}>
      {[...sites].map(([site, count]) => <div className="t-meta" style={{overflowWrap:'anywhere'}} key={site}>{site} · {count}</div>)}
    </Popover>}
  </>
}

export function EverywhereOnce({chatId, item}: {chatId:string; item:BbProductInteraction}) {
  const [state, setState] = useState<'ready' | 'pending' | 'done'>('ready')
  const [failure, setFailure] = useState('')
  const submitted = useRef(false)
  const rules = item.webSearch?.rules
  const empty = item.status === 'allowed' && item.effect === 'applied' && item.webSearch?.links?.length === 0
  const blocked = item.status === 'denied' && item.auto === true && !item.effect
  const eligible = rules && !item.originChatId && !rules.everywhere_once && (empty || blocked)
  // Subscribe to the composer's saved setting as well as the historical card.
  // A successful click must survive closing and reopening this chat.
  const focus = useData(eligible && rules.only.length ? 'focus:' + chatId : null,
    () => get<KbChatSearchRules>(chatPath(chatId) + '/search-rules'), true)
  if (!eligible) {return null}
  if (rules.only_empty) {return <p>{ru() ? 'Добавьте сайт в правила поиска этого чата.' : 'Add a site to this chat’s search rules.'}</p>}
  if (!rules.only.length) {return null}
  if (state === 'done' || focus.data?.everywhere_once === true) {return <p role="status">{ru() ? 'Следующий поиск в этом чате один раз пройдёт без списка разрешённых сайтов.'
    : 'The next search in this chat will ignore the allowed list once.'}</p>}
  async function allow() {
    if (submitted.current) {return}
    submitted.current = true
    setState('pending')
    setFailure('')
    try {
      await send('POST', chatPath(chatId) + '/search-rules/everywhere-once')
      setState('done')
      invalidate('focus:' + chatId)
    } catch (error) {
      submitted.current = false
      setState('ready')
      setFailure(error instanceof Error && error.message ? error.message : 'Could not change the search rules.')
    }
  }
  return <div className="x-note__acts">
    <button type="button" disabled={state === 'pending' || focus.loading} className="chip line" onClick={() => void allow()}>
      {ru() ? 'Искать везде один раз' : 'Search everywhere once'}
    </button>
    {failure && <span role="alert">{failure}</span>}
  </div>
}

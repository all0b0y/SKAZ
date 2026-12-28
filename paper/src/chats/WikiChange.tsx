import { useLayoutEffect, useRef, useState } from 'react'
import { Icon, Markdown } from '../core'
import type { BbWikiCard } from '../types'
import './wikiChange.css'

const quoted = (title: string) => '“' + title + '”'
export const wikiTitle = (card: BbWikiCard, title: string) => ({
  create: 'Create the page ' + quoted(title) + '?',
  edit: 'Change the page ' + quoted(title) + '?',
  rename: 'Rename the page ' + quoted(title) + '?',
  delete: 'Delete the page ' + quoted(title) + '?',
})[card.action]
/** A deletion never carries the neutral "Allow once". */
export const wikiVerb: Record<BbWikiCard['action'], string> = { create: 'Create', edit: 'Change', rename: 'Rename', delete: 'Delete' }

function linked(card: BbWikiCard) {
  const n = card.linkingPages
  if (card.action === 'rename') {return n ? (n === 1 ? '1 page links' : n + ' pages link') + ' here. Links will use the new title.' : 'No other page links here.'}
  return n ? (n === 1 ? '1 page links' : n + ' pages link') + ' here. Those links will become plain text. You can undo this.' : 'No other page links here. You can undo this.'
}

/** What exactly happens to the wiki, in the words of the page and not in the words of the tool. */
export function WikiChange({ card, title }: { card: BbWikiCard; title: string }) {
  const body = useRef<HTMLDivElement>(null)
  const [open, show] = useState(false)
  const [long, setLong] = useState(false)
  useLayoutEffect(() => {
    const el = body.current
    if (!el) {return}
    const measure = () => setLong(el.scrollHeight > 232)
    const observer = new ResizeObserver(measure)
    for (const child of el.children) {observer.observe(child)}
    measure()
    return () => observer.disconnect()
  }, [card])
  return <div className="wk56" data-action={card.action}>
    {card.action === 'rename' && card.newTitle && <p className="wk56__name"><del>{title}</del><Icon name="arrow-right"/><ins>{card.newTitle}</ins></p>}
    {!!card.changes.length && card.action !== 'rename' && <div className="wk56__body" ref={body} data-cut={long && !open || undefined}>
      {card.changes.map((change, i) => <div className="wk56__c" data-op={change.op} key={i}>
        {change.before && (card.action === 'delete' ? <Markdown text={change.before}/> : <del><Markdown text={change.before}/></del>)}
        {change.after && <ins><Markdown text={change.after}/></ins>}
        {change.citationsBefore !== undefined && change.citationsAfter !== undefined && change.citationsBefore > change.citationsAfter &&
          <p className="wk56__note">Removes {change.citationsBefore - change.citationsAfter} {change.citationsBefore - change.citationsAfter === 1 ? 'source' : 'sources'}</p>}
      </div>)}
    </div>}
    {long && <button type="button" className="wk56__more" aria-expanded={open} onClick={() => show(!open)}>{open ? 'Show less' : 'Show the whole text'}</button>}
    {card.more > 0 && <p className="wk56__note">And {card.more} more {card.more === 1 ? 'change' : 'changes'}.</p>}
    {(card.action === 'rename' || card.action === 'delete') && <p className="wk56__note">{linked(card)}</p>}
  </div>
}

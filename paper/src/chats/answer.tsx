import { createContext, Fragment, lazy, memo, Suspense, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { go, Icon, Inline, invalidate, Markdown, openReader, report, send } from '../core'
import type { BbChatMessage, KbAnswerBlockPart, KbCitation, KbMessagePart, KbPagePart, KbWebLink, KbWikiFixPart } from '../types'
import { chatPath, engineNames } from './model'
import { citationRows, citedLocations, groupCitations, locationLabel, sameLocation } from './citations'
import type { CitationGroup } from './citations'
import { ClosedQuestion } from './question'
import type { FollowUp } from './question'

const ResultFile = lazy(() => import('./files'))

function External({ url, children }: { url: string; children: ReactNode }) {
  if (URL.canParse(url)) {
    const link = new URL(url)
    if (!link.username && !link.password && (link.protocol === 'https:' || link.protocol === 'http:')) {
      return <a href={link.href} target="_blank" rel="noopener noreferrer">{children}</a>
    }
  }
  return <>{children}</>
}

export function WebLinks({ links, title }: { links: Array<KbWebLink>; title: string }) {
  const [open, setOpen] = useState(false)
  return <div className="x-note">
    <div className="x-note__l"><span className="x-note__k">Web</span>
      <span>{title} · {links.length} {links.length === 1 ? 'link' : 'links'}</span>
      {links.length > 0 && <button type="button" className="x-note__a" aria-expanded={open} onClick={() => setOpen(!open)}>Links</button>}
    </div>
    {open && <ul className="x-note__list">{links.map((link, index) => <li key={index}>
      <External url={link.url}>{link.title}</External> <span>{link.site}</span>
    </li>)}</ul>}
  </div>
}

function Own() {
  return <span className="kb-cite is-own" title="The agent’s own knowledge, not from your library">own</span>
}

function WikiCitation({ source }: { source: KbPagePart }) {
  return <button type="button" className="kb-cite" disabled={source.available === false}
    title={source.page.title} aria-label={source.page.title}
    onClick={() => openReader('wiki', source.page.id, source.block_id ?? undefined)}><Icon name="book-open" /></button>
}

function Change({ part, path, writable }: { part: KbWikiFixPart; path: string; writable: boolean }) {
  const [state, setState] = useState<'idle' | 'dismissed' | 'pending' | 'done'>('idle')
  async function apply() {
    setState('pending')
    try {
      await send('POST', path + '/wiki-fixes/' + encodeURIComponent(part.id) + '/apply')
      setState('done')
      invalidate('wiki')
      invalidate('chats')
    } catch (error) { setState('idle'); report(error) }
  }
  if (state === 'dismissed') {return null}
  return <div className="x-note">
    <div className="x-note__l"><span className="x-note__k">Wiki</span>
      <button type="button" onClick={() => go('wiki', { p: part.page.id })}>A change to «{part.page.title}»</button>
    </div>
    <p className="x-note__was">{part.before}</p><p className="x-note__now">{part.after}</p>
    {writable && part.available && part.status === 'proposed' && state !== 'done' && <div className="x-note__acts">
      <button type="button" className="btn fill sm" disabled={state === 'pending'} onClick={() => void apply()}>Apply</button>
      <button type="button" className="x-note__a" disabled={state === 'pending'} onClick={() => setState('dismissed')}>Not now</button>
    </div>}
  </div>
}

type Cite = (citation: KbCitation) => ReactNode
const Citation = createContext<Cite>(() => null)

function AnswerBlock({ part, cite }: { part: KbAnswerBlockPart; cite: Cite }) {
  const [reserved] = useState(part.state === 'drawing')
  if (reserved) {return <div style={{ display: 'flow-root', minHeight: 180 }}>
    {part.state === 'drawing'
      ? <div className="kb-table" aria-busy="true" aria-label="Drawing answer" style={{ height: 160 }} />
      : <RenderedBlock part={part} cite={cite} />}
  </div>}
  return <RenderedBlock part={part} cite={cite} />
}

function RenderedBlock({ part, cite }: { part: KbAnswerBlockPart; cite: Cite }) {
  const block = part.block
  if (part.state === 'broken') {return <p className="t-meta">{part.error ?? 'This block could not be displayed.'}</p>}
  // The reference has comparison tables and prose. Use the backend's checked
  // Markdown for formats without their own design in the reference.
  if (block?.kind !== 'compare') {return part.markdown ? <Markdown text={part.markdown} /> : <p>{block?.title}</p>}
  return <>
    {block.title && <p><strong>{block.title}</strong></p>}
    <div className="kb-table"><table><thead><tr><th />{block.columns.map((col, i) => <th key={i}>{col}</th>)}</tr></thead>
      <tbody>{block.rows.map(row => <tr key={row.id}><th>{row.label}</th>
        {row.cells.map((cell, j) => <td key={j}>{cell?.text}
          {cell?.src.map((i, index) => {
            const src = part.sources[i]
            if (!src) {return null}
            if (src.type === 'cite') {
              const previous = part.sources[cell.src[index - 1] ?? -1]
              if (previous?.type === 'cite' && sameLocation(previous.citation, src.citation)) {return null}
              return <Fragment key={index}>{cite(src.citation)}</Fragment>
            }
            if (src.type === 'page') {return <WikiCitation key={index} source={src} />}
            return <External key={index} url={src.url}>{src.site}</External>
          })}
          {cell?.agent && <Own />}
        </td>)}
      </tr>)}</tbody>
    </table></div>
  </>
}

// Chat overview still offers each distinct passage in the conversation.
export function citationList(messages:Array<BbChatMessage>) {
  return new Map(citationRows(messages).map(c => [JSON.stringify([c.material_id, c.seg, c.quote]), c]))
}

const dayMonth = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })

function dateLabel(value: string | null | undefined) {
  if (!value) {return ''}
  const time = Date.parse(value)
  return Number.isFinite(time) ? dayMonth.format(time) : ''
}

function sourceInfo(c: KbCitation) {
  if (!c.available) {
    const date = dateLabel(c.deleted_at)
    return 'Removed from your library' + (date ? ' on ' + date : '')
  }
  if (c.start_ms !== null) {return ['Recording', dateLabel(c.created_at)].filter(Boolean).join(' · ')}
  if (c.site) {return 'Web page · ' + c.site}
  return [c.by, c.year].filter(Boolean).join(' · ')
}

function SourceRow({ group, open }: { group: CitationGroup; open: (c: KbCitation) => void }) {
  const [all, setAll] = useState(false)
  const first = group.rows.find(c => c.available) ?? group.rows[0]
  if (!first) { return null }
  const title = first.material_title ?? 'Source unavailable'
  const info = sourceInfo(first)
  const locations = citedLocations(group)
  return <li className={'s54-i' + (first.available ? '' : ' is-gone')}>
    <b>{group.number}</b>
    <div>
      <button type="button" className="s54-t" disabled={!first.available} title={title} onClick={() => open(first)}>{title}</button>
      <div className="s54-m">
        {info && <span>{info}</span>}
        {(all ? locations : locations.slice(0, 8)).map(c =>
          <button type="button" key={locationLabel(c)} onClick={() => open(c)}>{locationLabel(c)}</button>)}
        {!all && locations.length > 8 && <button type="button" onClick={() => setAll(true)}>+{locations.length - 8}</button>}
      </div>
    </div>
  </li>
}

export function AnswerSources({ messages, chatId, children }: {
  messages: Array<BbChatMessage>; chatId?: string; children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const { documents, open, cite } = useMemo(() => {
    const rows = citationRows(messages)
    const documents = groupCitations(rows)
    const numbers = new Map(documents.map(doc => [doc.materialId, doc.number]))
    const answerId = messages.at(-1)?.id
    function open(c: KbCitation) {
      const index = rows.indexOf(c)
      if (index >= 0 && c.available) {openReader('material', c.material_id, c.seg, { rows, index, answerId, chatId })}
    }
    function cite(c: KbCitation) {
      const number = numbers.get(c.material_id)
      const at = locationLabel(c)
      const data = { 'data-src': number, 'data-material': c.material_id, 'data-answer-id': answerId, 'data-seg': c.seg }
      if (!c.available) {return <span className="kb-cite is-gone" {...data} title={sourceInfo(c)}>{number}</span>}
      return <button type="button" className="kb-cite" {...data} title={c.material_title ?? undefined}
        aria-label={'Source ' + number + (at ? ', ' + at : '')} onClick={() => open(c)}>
        {number}{at && <sub>{at}</sub>}
      </button>
    }
    return { documents, open, cite }
  }, [messages, chatId])
  return <Citation.Provider value={cite}>
    {children}
    {documents.length > 0 && <div className="s54" data-open={expanded}>
      <button type="button" className="s54-sum" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon name="book-open" />{documents.length} {documents.length === 1 ? 'source' : 'sources'}<Icon name="chevron-down" className="chev" />
      </button>
      <ol className="s54-l">{expanded && documents.map(group => <SourceRow key={group.materialId} group={group} open={open} />)}</ol>
    </div>}
  </Citation.Provider>
}

export const Answer = memo(function Answer({ message, chatId, writable, followUp }: {
  message: BbChatMessage; chatId: string; writable: boolean; followUp?: FollowUp
}) {
  const cite = useContext(Citation)
  const path = chatPath(chatId) + '/messages/' + encodeURIComponent(message.id)
  const parts = message.parts
  const files = parts.filter(p => p.type === 'file')
  const body: Array<ReactNode> = []
  const notes: Array<ReactNode> = []
  const inline: Array<ReactNode> = []
  const flush = () => {
    if (!inline.length) {return}
    body.push(<p key={'p-' + body.length}>{inline.splice(0)}</p>)
  }
  let previous: KbCitation | undefined
  function render(part: KbMessagePart, index: number) {
    if (part.type !== 'cite' && (part.type !== 'text' || part.text.trim())) { previous = undefined }
    switch (part.type) {
      case 'tool':
      case 'permission': // Shown in the work trace.
      case 'file': // Collected into the result-file strip below the answer.
      case 'memory':
      case 'text_only': // No additional reference controls.
        break
      case 'text':
        if (/\n/.test(part.text)) {
          flush()
          body.push(<Markdown key={index} text={part.text} />)
        } else {inline.push(<Inline text={part.text} key={index} />)}
        break
      case 'cite':
        if (!sameLocation(previous, part.citation)) { inline.push(<Fragment key={index}>{cite(part.citation)}</Fragment>) }
        previous = part.citation
        break
      case 'web_cite':
        inline.push(<External key={index} url={part.url}>{part.title}</External>)
        break
      case 'page':
        inline.push(<WikiCitation key={index} source={part} />)
        break
      case 'connection':
        flush()
        body.push(<Markdown key={index} text={part.inference} />)
        break
      case 'answer_block':
        flush()
        body.push(<AnswerBlock key={part.id} part={part} cite={cite} />)
        break
      case 'study':
        notes.push(<div className="x-note" key={index}><div className="x-note__l"><span className="x-note__k">Study</span>
          <span>{part.kind === 'deck' ? 'Deck' : 'Test'} «{part.title}» · {part.total} {part.kind === 'deck' ? 'cards' : 'questions'}</span>
          <button type="button" className="x-note__a" onClick={() => go('study', { d: part.save.page_id ?? part.id })}>Open</button>
        </div></div>)
        break
      case 'wiki_fix': notes.push(<Change key={part.id} part={part} path={path} writable={writable} />); break
      case 'web_search':
        if (part.links.length) {notes.push(<WebLinks key={part.id} links={part.links} title={'Searched the web for «' + part.query + '»'} />)}
        break
      case 'knowledge': inline.push(<Own key={index} />); break
      case 'question':
        notes.push(<ClosedQuestion key={part.id} part={part} who={engineNames[part.engine]} send={followUp} />)
        break
    }
  }
  parts.forEach(render)
  flush()
  return <>
    {body.length > 0 && <div className="kb-md">{body}</div>}
    {files.length > 0 && <div className="rf53s"><Suspense fallback={<div style={{ minHeight: 72 }} />}>
      {files.map(file => <ResultFile file={file} key={file.id} chatId={chatId} messageId={message.id} />)}
    </Suspense></div>}
    {notes}
    {message.failure && <div className="stopped" role="alert">{message.failure.message}</div>}
  </>
})

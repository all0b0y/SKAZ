import { Fragment, lazy, memo, Suspense, useState } from 'react';
import type { ReactNode } from 'react';
import { go, Inline, invalidate, Markdown, openReader, report, send } from '../core'
import type { BbChatMessage, KbAnswerBlockPart, KbCitation, KbMessagePart, KbWebLink, KbWikiFixPart } from '../types'
import { chatPath, engineNames, position } from './model'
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

function Basis() {
  const [open, setOpen] = useState(false)
  return <div className="x-note kn53" data-open={open}>
    <div className="x-note__l"><span className="x-note__k">Basis</span>
      <span>Part of this answer is the model’s general knowledge, not your materials.</span>
      <button type="button" className="x-note__a" aria-expanded={open} onClick={() => setOpen(!open)}>Why</button>
    </div>
    <p className="kn53__more">Sentences with a number come from your materials. Web results keep their own links. The rest has no source in your library.</p>
  </div>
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

type Cite = (citation: KbCitation, short: boolean) => ReactNode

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
          {cell?.src.map(i => {
            const src = part.sources[i]
            if (!src) {return null}
            if (src.type === 'cite') {return cite(src.citation, true)}
            if (src.type === 'page') {return <button type="button" key={i} className="kb-cite" disabled={!src.available}
              onClick={() => openReader('wiki', src.page.id, src.block_id ?? undefined)}>{src.page.title}</button>}
            return <External key={i} url={src.url}>{src.site}</External>
          })}
        </td>)}
      </tr>)}</tbody>
    </table></div>
  </>
}

const keyOf = (c:KbCitation) => JSON.stringify([c.material_id,c.seg,c.quote])

export function citationList(messages:Array<BbChatMessage>) {
  const sources = new Map<string,KbCitation>()
  for (const message of messages) {for (const part of message.parts) {
    if (part.type === 'cite') {sources.set(keyOf(part.citation),part.citation)}
    if (part.type === 'answer_block') {for (const src of part.sources) {
      if (src.type === 'cite') {sources.set(keyOf(src.citation),src.citation)}
    }}
  }}
  return sources
}

export const Answer = memo(function Answer({ message, chatId, writable, followUp }: {
  message: BbChatMessage; chatId: string; writable: boolean; followUp?: FollowUp
}) {
  const sources = citationList([message])
  const rows = [...sources.values()].filter(c => c.available)
  // The citation index is the paragraph within the material. The reader steps through this answer.
  const indexes = new Map(rows.map((c,index) => [keyOf(c),index]))
  function cite(c:KbCitation,short:boolean) {
    const key = keyOf(c)
    const index = indexes.get(key)
    const number = index === undefined ? '—' : index+1
    const at = position(c)
    const title = c.material_title ?? 'Source unavailable'
    return <button type="button" key={key} className={short ? 'kb-cite' : 'src'} data-src={number} data-material={c.material_id}
      data-answer-id={message.id} data-seg={c.seg} disabled={!c.available} title={title + ' · ' + at}
      onClick={() => {
        if (index !== undefined) {openReader('material',c.material_id,c.seg,{rows,index,answerId:message.id,chatId:writable ? chatId : undefined})}
      }}>
      {short ? number : <><b>{number}</b><span className="t">{title}</span><span className="m">{at}</span></>}
    </button>
  }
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
  function render(part: KbMessagePart, index: number) {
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
        inline.push(<Fragment key={index}>{cite(part.citation,true)}</Fragment>)
        break
      case 'web_cite':
        inline.push(<External key={index} url={part.url}>{part.title}</External>)
        break
      case 'page':
        inline.push(<button type="button" key={index} className="kb-cite" disabled={part.available === false}
          onClick={() => openReader('wiki', part.page.id, part.block_id ?? undefined)}>{part.page.title}</button>)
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
      case 'knowledge': notes.push(<Basis key={index} />); break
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
    {sources.size > 0 && <div className="srcs">{[...sources.values()].map(c => cite(c,false))}</div>}
    {notes}
    {message.failure && <div className="stopped" role="alert">{message.failure.message}</div>}
  </>
})

import { createContext, Fragment, lazy, memo, Suspense, useContext, useMemo, useRef, useState } from 'react';
import { useAnswerTiming } from './turnTiming'
import { AnimalLoader } from '../shared/AnimalLoader'
import type { ReactNode } from 'react';
import { Formatted, go, Icon, invalidate, openReader, report, send } from '../core'
import { compactWebNotices, finalAnswerText, knowledgeLabel, markAt, unavailableWeb } from '../shared/liveMarkdown'
import type { BbChatMessage, KbAnswerBlockPart, KbCitation, KbMessagePart, KbPagePart, KbWebLink, KbWikiFixPart } from '../types'
import { useBeside } from './beside'
import { chatPath, engineNames } from './model'
import { citationRows, citedLocations, groupCitations, locationLabel, sameLocation } from './citations'
import type { CitationGroup } from './citations'
import { AnswerBlock } from './blocks'
import { RecoveredCanvas } from './canvas'
import { joinedParts, splitCanvas } from './canvas/messages'
import { CanvasMessage, useCanvasLanguage } from './canvas/state'
import { canvasTurnId } from '../../../frontend/src/api/bbCanvas'
import { withPapers } from '../explore/names'
import { studyRoute, studyStart } from '../study/route'
import type { Evidence } from './blocks/types'
import { ClosedQuestion } from './question'
import { EverywhereOnce, HiddenSites } from './WebRules'
import type { BbProductInteraction } from '../types'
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

export function WebLinks({ links, title, searches, chatId }: {
  links: Array<KbWebLink>; title: string; searches: ReadonlyArray<BbProductInteraction>; chatId?: string
}) {
  const [open, setOpen] = useState(false)
  const latest = searches[0]
  return <div className="x-note">
    <div className="x-note__l" style={{flexWrap:'wrap',overflowWrap:'anywhere'}}><span className="x-note__k">Web</span>
      <span>{title} · {links.length} {links.length === 1 ? 'link' : 'links'}</span>
      <HiddenSites searches={searches}/>
      {links.length > 0 && <button type="button" className="x-note__a" aria-expanded={open} onClick={() => setOpen(!open)}>Links</button>}
    </div>
    {open && <ul className="x-note__list">{links.map((link, index) => <li key={index}>
      <External url={link.url}>{link.title}</External> <span>{link.site}</span>
    </li>)}</ul>}
    {chatId && latest && !links.length && <EverywhereOnce key={latest.id} item={latest} chatId={chatId}/>}
  </div>
}

function Own() {
  const ru = useCanvasLanguage() === 'ru'
  return <span className="kb-cite is-own">{knowledgeLabel(ru)}</span>
}

function WikiCitation({ source }: { source: KbPagePart }) {
  return <button type="button" className="kb-cite" disabled={source.available === false}
    data-page={source.page.id} data-block-id={source.block_id ?? undefined}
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

type Cite = (citation: KbCitation, captioned?: boolean) => ReactNode
const Citation = createContext<Cite>(() => null)

function evidenceFor(part: KbAnswerBlockPart, cite: Cite) {
  return ({ src = [], agent }: Evidence) => <>
    {src.map((i, index) => {
      const source = part.sources[i]
      if (!source) {return null}
      if (source.type === 'cite') {
        const previous = part.sources[src[index - 1] ?? -1]
        if (previous?.type === 'cite' && sameLocation(previous.citation, source.citation)) {return null}
        const captioned = index === 0 && part.block?.kind === 'quote'
        return <Fragment key={index}>{cite(source.citation, captioned)}</Fragment>
      }
      if (source.type === 'page') {return <WikiCitation key={index} source={source} />}
      return <External key={index} url={source.url}>{source.site}</External>
    })}
    {agent && <Own />}
  </>
}

export type ReferencePart = Extract<KbMessagePart,{type:'connection'|'page'|'web_cite'|'cite'}>
export function AnswerReference({part}: {part:ReferencePart}) {
  const cite = useContext(Citation)
  if (part.type === 'page') {return <WikiCitation source={part}/>}
  if (part.type === 'web_cite') {return <External url={part.url}>{part.title}</External>}
  if (part.type === 'cite') {return <>{cite(part.citation)}</>}
  return <blockquote>
    {part.folders.map((side,i) => <p key={i}><b>{side.folder_name}</b> · {side.text} {cite(side.citation)}</p>)}
    {part.inference && <p><i>Agent inference</i> · {part.inference}</p>}
  </blockquote>
}

export function CheckedBlock({part,chatId,canvasIndex,stopped}: {part:KbAnswerBlockPart;chatId?:string;canvasIndex?:number;stopped:boolean}) {
  const cite = useContext(Citation)
  return <AnswerBlock part={part} refs={evidenceFor(part,cite)} chatId={chatId} canvasIndex={canvasIndex} stopped={stopped}/>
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

const outsideFocus = (c: {quote_status?:unknown}) => c.quote_status === 'out_of_focus'
const outsideLabel = 'Outside this chat’s focus'

function sourceInfo(c: KbCitation) {
  if (!c.available) {
    const date = dateLabel(c.deleted_at)
    return 'Removed from your library' + (date ? ' on ' + date : '')
  }
  if (c.start_ms !== null) {return ['Recording', dateLabel(c.created_at)].filter(Boolean).join(' · ')}
  if (c.site) {return 'Web page · ' + c.site}
  return [c.by, c.year].filter(Boolean).join(' · ')
}

function evidence(c: KbCitation) {
  if (!c.quote_status || !c.available) {return ''}
  const excerpt = {
    matched:'The quoted words match.',
    missing:'Source linked without a quote.',
    mismatch:'Quote does not match the cited passage.',
    short:'The quote is too short to verify.',
    unavailable:'Source unavailable.',
    out_of_focus: outsideLabel + '.',
  }[c.quote_status]
  const claim = c.claim_status === 'contradicted' ? 'The source contradicts the claim.' :
    c.claim_status === 'supported' ? 'The cited text states this directly.' : 'The claim has not been verified.'
  return excerpt + ' ' + claim
}

function SourceRow({ group, open }: { group: CitationGroup; open: (c: KbCitation) => void }) {
  const [all, setAll] = useState(false)
  const first = group.rows.find(c => c.available) ?? group.rows[0]
  if (!first) { return null }
  if (group.rows.some(outsideFocus)) {
    return <li className="s54-i is-gone"><b>{group.number}</b><div className="s54-t">{outsideLabel}</div></li>
  }
  const title = first.material_title ?? 'Source unavailable'
  const info = sourceInfo(first)
  const locations = citedLocations(group)
  return <li className={'s54-i' + (first.available ? '' : ' is-gone')}>
    <b>{group.number}</b>
    <div>
      <button type="button" className="s54-t" disabled={!first.available} title={title} onClick={() => open(first)}>{title}</button>
      <div className="s54-m">
        {info && <span>{info}</span>}
        {[...new Set(group.rows.map(evidence).filter(Boolean))].map(label => <span key={label}>{label}</span>)}
        {(all ? locations : locations.slice(0, 8)).map(c =>
          <button type="button" key={locationLabel(c)} onClick={() => open(c)}>{locationLabel(c)}</button>)}
        {!all && locations.length > 8 && <button type="button" onClick={() => setAll(true)}>+{locations.length - 8}</button>}
      </div>
    </div>
  </li>
}

// One row closes an answer: its sources on the left, its actions on the right. An opened list follows the row.
export function AnswerSources({ messages, chatId, actions, children }: {
  messages: Array<BbChatMessage>; chatId?: string; actions?: ReactNode; children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const { documents, open, cite } = useMemo(() => {
    const citations = citationRows(messages)
    const outside = new Set(citations.filter(outsideFocus).map(c => c.material_id))
    const rows = citations.filter(c => !outside.has(c.material_id))
    const documents = groupCitations(citations)
    const numbers = new Map(documents.map(doc => [doc.materialId, doc.number]))
    const answerId = messages.at(-1)?.id
    function open(c: KbCitation) {
      const index = rows.indexOf(c)
      if (index >= 0 && c.available) {openReader('material', c.material_id, c.seg, { rows, index, answerId, chatId })}
    }
    function cite(c: KbCitation, captioned = false) {
      const number = numbers.get(c.material_id)
      if (outsideFocus(c) || outside.has(c.material_id)) {return <span className="kb-cite is-gone" title={outsideLabel}>{number}</span>}
      const at = locationLabel(c)
      const data = { 'data-src': number, 'data-material': c.material_id, 'data-answer-id': answerId, 'data-seg': c.seg }
      if (!c.available) {return <span className="kb-cite is-gone" {...data} title={sourceInfo(c)}>{number}</span>}
      const status = evidence(c)
      const warning = c.claim_status === 'contradicted' ? 'Contradicted by source' :
        c.quote_status === 'mismatch' ? 'Quote mismatch' : c.quote_status === 'short' ? 'Quote too short' : ''
      return <><button type="button" className="kb-cite" {...data} title={[c.material_title,status].filter(Boolean).join(' · ')}
        aria-label={'Source ' + number + (at ? ', ' + at : '') + (status ? '. ' + status : '')} onClick={() => open(c)}>
        {number}{at && !captioned && <sub>{at}</sub>}
      </button>{warning && <small title={status}> ({warning})</small>}</>
    }
    return { documents, open, cite }
  }, [messages, chatId])
  return <Citation.Provider value={cite}>
    {children}
    {(documents.length > 0 || !!actions) && <div className="s54" data-open={expanded}>
      <div className="s54-row">
        {documents.length > 0 && <button type="button" className="s54-sum" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <Icon name="book-open" />{documents.length} {documents.length === 1 ? 'source' : 'sources'}<Icon name="chevron-down" className="chev" />
        </button>}
        {actions}
      </div>
      <ol className="s54-l">{expanded && documents.map(group => <SourceRow key={group.materialId} group={group} open={open} />)}</ol>
    </div>}
  </Citation.Provider>
}

export const Answer = memo(function Answer({ message, chatId, writable, followUp, streaming }: {
  message: BbChatMessage; chatId: string; writable: boolean; followUp?: FollowUp; streaming?: boolean
}) {
  const cite = useContext(Citation)
  const papers = useBeside()?.papers
  const path = chatPath(chatId) + '/messages/' + encodeURIComponent(message.id)
  const root = useRef<HTMLDivElement>(null)
  const parts = message.parts
  const files = parts.filter(p => p.type === 'file')
  const body: Array<ReactNode> = []
  const notes: Array<ReactNode> = []
  let canvasIndex = 0
  // Everything the agent wrote between two blocks is one document. Citations keep their place in it.
  let text = ''
  let marks: Array<ReactNode> = []
  const put = (node: ReactNode) => { text += markAt(marks.push(node) - 1) }
  const flush = () => {
    if (text.trim()) {
      const plain = compactWebNotices(text).replaceAll(unavailableWeb, () =>
        markAt(marks.push(<span className="mut">Web source unavailable</span>) - 1))
      const shown = papers ? withPapers(plain, marks, papers) : plain
      body.push(<Formatted key={'t-' + body.length} text={shown} marks={marks} chatId={writable ? chatId : undefined} />)
    }
    text = ''
    marks = []
  }
  // Two messages of one turn, before and after a tool call, are two texts.
  const starts = new Set(message.bbAssistant?.fragments.map(fragment => fragment.partStart))
  let previous: KbCitation | undefined
  function render(part: KbMessagePart, index: number) {
    if (part.type !== 'cite' && (part.type !== 'text' || part.text.trim())) { previous = undefined }
    if (starts.has(index)) {flush()}
    switch (part.type) {
      case 'tool':
      case 'permission': // Shown in the work trace.
        flush()
        break
      case 'file': // Collected into the result-file strip below the answer.
      case 'memory':
      case 'text_only': // No additional reference controls.
        break
      case 'text':
        for (const piece of splitCanvas(part.text,streaming || message.state === 'streaming' ? 'writing' :
          message.state === 'done' ? 'done' : 'stopped')) {
          if (piece.kind === 'text') {text += finalAnswerText(piece.text, () => markAt(marks.push(<Own />) - 1)); continue}
          flush()
          body.push(<RecoveredCanvas key={'canvas-' + index + '-' + body.length} body={piece.body} closed={piece.closed}
            canvasIndex={canvasIndex++} chatId={writable ? chatId : undefined}/>)
        }
        break
      case 'cite':
        if (!sameLocation(previous, part.citation)) { put(cite(part.citation)) }
        previous = part.citation
        break
      case 'web_cite':
      case 'page':
        put(<AnswerReference part={part}/>)
        break
      case 'connection':
        flush()
        body.push(<AnswerReference key={'connection-' + index} part={part}/>)
        break
      case 'answer_block':
        flush()
        body.push(<AnswerBlock key={part.id + ':' + index} part={part} stopped={!streaming && message.state !== 'streaming'} refs={evidenceFor(part, cite)} chatId={writable ? chatId : undefined}
          canvasIndex={part.kind === 'canvas' || part.block?.kind === 'canvas' ? canvasIndex++ : undefined}/>)
        break
      case 'study':
        notes.push(<div className="x-note x-study" key={index} data-kind={part.kind}><div className="x-note__l"><span className="x-note__k">Study</span>
          <span><b>{part.title}</b> · {part.total} {part.kind === 'deck' ? 'cards' : 'questions'}</span>
          {part.kind === 'deck' && part.save.page_id && <button type="button" className="x-note__a" onClick={() => go('study', studyRoute(part))}>Open deck</button>}
          <button type="button" className="btn fill sm" data-act="study-start" onClick={() => go('study', studyStart(part, writable ? chatId : undefined))}>
            {part.kind === 'deck' ? 'Study the cards' : 'Take the test'}</button>
        </div></div>)
        break
      case 'wiki_fix': notes.push(<Change key={part.id} part={part} path={path} writable={writable} />); break
      case 'web_search':
        // TurnView merges verified links across the message and product records.
        break
      case 'knowledge': put(<Own />); break
      case 'question':
        notes.push(<ClosedQuestion key={part.id} part={part} who={engineNames[part.engine]} send={followUp} />)
        break
    }
  }
  joinedParts(parts,starts).forEach(render)
  flush()
  // A completed receipt can precede the first actual text in a snapshot.
  // Start observing when the committed result has an element to measure.
  const hasResult = body.length > 0 || files.length > 0
  useAnswerTiming(root, writable && !streaming && hasResult ? chatId : undefined, message.bbAssistant?.turnId, message)
  return <CanvasMessage turnId={canvasTurnId(message)}>
    {body.length > 0 && <div ref={root} className="kb-md">{body}</div>}
    {files.length > 0 && <div ref={body.length ? undefined : root} className="rf53s"><Suspense fallback={
      <div data-format-pending="" role="status" aria-label="Loading files…" style={{ minHeight: 72 }}><AnimalLoader size="inline"/></div>}>
      {files.map(file => <ResultFile file={file} key={file.id} chatId={chatId} messageId={message.id} />)}
    </Suspense></div>}
    {notes}
  </CanvasMessage>
})

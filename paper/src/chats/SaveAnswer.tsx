import { useMemo, useState } from 'react'
import { AnimalLoader } from '../shared/AnimalLoader'
import { get, go, Icon, invalidate, Popover, report, RequestError, send, useData } from '../core'
import type { BbChatMessage, KbSavedAnalysis } from '../types'
import { useCatalog, WIKI } from '../wiki/data'
import type { PageName } from '../wiki/data'
import { chatPath, chatRequest, copy, copyTextOfAnswers, textOf } from './model'
import { AnswerActions } from './reference'

type Source = 'legacy' | 'bb'
type Props = {
  i: number; messages: ReadonlyArray<BbChatMessage>; chatId: string; source?: Source
  question?: BbChatMessage; answer: BbChatMessage
}

async function saveAnswer(source: Source, chatId: string, answer: BbChatMessage, pageId?: string) {
  if (source === 'legacy') {
    return send<KbSavedAnalysis>('POST', chatPath(chatId) + '/messages/' + encodeURIComponent(answer.id) + '/save',
      undefined, pageId ? { page_id: pageId } : undefined)
  }
  const result = await chatRequest({ op: 'saveAnswer', chatId, messageId: answer.id, ...(pageId && { pageId }) })
  if (result.kind !== 'saved') {throw new Error('The chat service did not confirm the save.')}
  return result.page
}

// r054, js/j.js, J1. Load the catalog only while choosing a destination.
function Destinations({ question, save }: { question?: BbChatMessage; save: (pageId?: string) => void }) {
  const { rows, tail, loading, error, retry } = useCatalog()
  const title = question && textOf(question).trim().split('\n')[0]
  return <>
    <div className="pop__sec">Save to wiki</div>
    <button type="button" className="mi" onClick={() => save()}><Icon name="plus" />
      <span className="t">New page{title && <small>«{title}»</small>}</span></button>
    <div className="pop__sec">Add to a page</div>
    {rows.map(page => page.kind !== 'folder' && <button type="button" className="mi" key={page.id}
      onClick={() => save(page.id)}><Icon name="book-open" /><span className="t">{page.title}</span></button>)}
    {error && <button type="button" className="mi" onClick={retry}>{error} Retry</button>}
    <div ref={tail} role="status">{loading && <><AnimalLoader size="icon"/> Loading…</>}</div>
  </>
}

function Saved({ id, saved }: { id: string; saved?: KbSavedAnalysis }) {
  const lookup = useData(saved ? null : 'wiki:saved:' + id, () => get<Array<PageName>>(WIKI, { page_id: id }), true)
  const title = saved?.title ?? lookup.data?.[0]?.title
  if (!title) {return null}
  return <p className="m54-saved" role="status">Saved to <a href={'#' + encodeURIComponent(id)}
    onClick={e => { e.preventDefault(); go('wiki', { p: id }) }}>{title}</a>.{saved?.warning && ' ' + saved.warning}</p>
}

export function AnswerFooter({ i, messages, chatId, source, answer, question }: Props) {
  const [anchor, setAnchor] = useState<HTMLElement>()
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState<KbSavedAnalysis>()
  const id = saved?.id ?? answer.saved_page_id
  const hasContent = useMemo(() => !!copyTextOfAnswers(messages, chatId), [messages, chatId])
  const canSave = source && hasContent && answer.state === 'done' && !busy && !id
  async function save(pageId?: string) {
    if (!source || !canSave) {return}
    setAnchor(undefined)
    setBusy(true)
    try {
      setSaved(await saveAnswer(source, chatId, answer, pageId))
      invalidate('wiki:')
      invalidate('chats:thread:' + chatId)
    } catch (error) {
      if (error instanceof RequestError && error.code === 'ALREADY_SAVED') {invalidate('chats:thread:' + chatId)}
      else {report(error)}
    } finally {
      setBusy(false)
    }
  }
  return <>
    <AnswerActions i={i} copy={hasContent ? () => void copy(copyTextOfAnswers(messages, chatId)).catch(report) : undefined}
      wiki={canSave ? setAnchor : undefined} />
    {anchor && canSave && <Popover className="m54-save" anchor={anchor} label="Save to wiki" onClose={() => setAnchor(undefined)}>
      <Destinations question={question} save={pageId => void save(pageId)} />
    </Popover>}
    {busy && !id && <p className="m54-saved" role="status"><AnimalLoader size="icon"/>Saving…</p>}
    {id && <Saved id={id} saved={saved} />}
  </>
}

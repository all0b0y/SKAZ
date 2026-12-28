import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BbPreviewRequest, BbSourcePreview, KbMessageInput, KbSelection, KbTextSelection } from '../types'
import { chatRequest } from '../chats/model'
import type { Content } from './drafts'
import { asMention, tokenLabel } from './references'
import type { Item } from './references'

export function fieldRef(item: Item) {return tokenLabel(item.short ?? item.title,item.type === 'chat' ? 26 : 28)}
export function unique(rows:Array<Item>) {
  return Array.from(new Map(rows.map(row => [row.type+':'+row.id+':'+!!row.attachment,row])).values())
}
export function buildInput(content:Content, selection?:KbTextSelection | KbSelection) {
  const items = unique([...content.refs,...content.tokens.map(t => t.item)])
  const references = items.filter(x => x.type !== 'folder' && !x.attachment && !x.block)
  const files = items.filter(x => x.attachment && (!x.file || x.file.state === 'ready'))
  const {pin} = content
  const anchor = content.tokens.find(({item}) => item.type === 'material' && item.readerAnchor)?.item.readerAnchor
  const input:BbPreviewRequest['input'] = {
    ...(anchor && {reader_anchor:anchor}),
    text:content.text.trim() || content.refs.filter(x => !x.attachment).map(fieldRef).join(' '),
    mentions:references.map(asMention), attachments:files.map(x => x.id),
    quotes:pin && selection?.kind !== 'text' ? [{source:'chat',id:pin.chatId,message_id:pin.messageId,text:pin.text}] : [],
    ...(selection && {selection}),...(content.textOnly && {text_only:true}),
  }
  const limit = references.length > 50 || files.length > 50 ? 'Choose up to 50 references and 50 files per message.' :
    pin && pin.text.length > 8000 ? 'Select up to 8,000 characters.' :
    (content.text.length > 100_000 || input.text.length > 100_000) ? 'Use up to 100,000 characters in one message.' : ''
  return {input,references,files,items,limit,study:items.find(x => x.block)}
}
type Result = {key:object, text:string, data?:BbSourcePreview, error?:string}
export function previewProblem(input:KbMessageInput, result:BbSourcePreview) {
  const expected = {mention: input.mentions.length,attachment: input.attachments.length,quote:input.quotes.length}
  const seen = new Set<string>()
  for (const row of result.sources) {
    if (!Number.isInteger(row.index) || row.index < 0 || !(row.index < expected[row.kind])) {return 'The selection changed. Try sending again.'}
    if (seen.has(row.kind+row.index)) {return 'The selection changed. Try sending again.'}
    seen.add(row.kind+row.index)
  }
  if (seen.size !== expected.attachment+expected.mention+expected.quote) {return 'Some sources could not be checked. Try sending again.'}
  if (result.sources.some(s => s.state === 'unavailable' || s.state === 'omitted')) {
    return 'Remove unavailable sources or change your focus before sending.'
  }
  if ((result.requires_visual || input.text_only) && !result.can_text_only) {
    return 'This source has no usable text. Remove it or choose a source with text.'
  }
  if (result.requires_visual && !input.text_only) {return 'Frames of a video can’t be sent. Choose Text only to use its transcript.'}
  return ''
}

// Preview only explicit references. No extra calls for ordinary typing. A
// response for a previous question, scope or model cannot unlock this one.
export function useSourcePreview(request:BbPreviewRequest | undefined, scope:string) {
  // Words can change the final budget, but not which sources we preview while typing.
  const key = request ? JSON.stringify([{...request,input:{...request.input,text:undefined}},scope]) : ''
  const identity = useMemo(() => ({key}), [key])
  const [result,show] = useState<Result>()
  const latest = useRef(0)
  const active = useRef<typeof identity>()
  const timer = useRef<number>()
  const running = useRef<{text:string, promise:Promise<BbSourcePreview | undefined>}>()
  useLayoutEffect(() => {
    active.current = identity
    function cancel() {
      active.current = undefined
      latest.current++
      running.current = undefined
      window.clearTimeout(timer.current)
    }
    return cancel
  },[identity])
  function check(text = request?.input.text) {
    if (!request || text === undefined || identity !== active.current) {return}
    window.clearTimeout(timer.current)
    if (running.current?.text === text) {return running.current.promise}
    const promise = fetchPreview({...request,input:{...request.input,text}})
    running.current = {text,promise}
    void promise.finally(() => {if (running.current?.promise === promise) {running.current = undefined}})
    return promise
  }
  async function fetchPreview(input:BbPreviewRequest) {
    const n = ++latest.current
    const {text} = input.input
    show({key:identity,text})
    try {
      const data = await chatRequest(input)
      if (data.kind !== 'sources') {throw new Error('Could not check the selected sources.')}
      if (active.current !== identity || n !== latest.current) {return}
      show({key:identity,text,data})
      return data
    } catch (error) {
      if (identity === active.current && n === latest.current) {show({key:identity,text,error:error instanceof Error ? error.message : 'Could not check the selected sources.'})}
    }
  }
  const currentCheck = useRef(check)
  useLayoutEffect(() => {currentCheck.current = check})
  useEffect(() => {
    if (!key) {return}
    timer.current = window.setTimeout(() => {void currentCheck.current()},225)
    return () => {window.clearTimeout(timer.current)}
  },[key])
  const current = key && result?.key === identity ? result : undefined
  const data = current?.data
  const problem = request && data ? previewProblem(request.input,data) : current?.error
  async function forSend(text:string) {
    if (identity !== active.current) {return}
    const verified = current?.text === text && data && !problem ? data : await check(text)
    return identity === active.current ? verified : undefined
  }
  return {data,problem,check,forSend}
}

const reasons = new Map(Object.entries({
  BB_SOURCE_NO_TEXT:'No readable text is available.',
  BB_ATTACHMENT_FOCUS:'Outside this chat’s focus.',
  BB_ATTACHMENT_UNAVAILABLE:'No longer in your library.',
  BB_FILE_MISSING:'The copy is gone. Attach it again.',
  BB_PICTURE_LIMIT:'Up to 20 pictures fit in one message.',
  BB_REGION_UNAVAILABLE:'The selected image is unavailable. Reopen it in the reader.',
  BB_REGION_NO_TEXT:'The selected area has no text. Choose a text selection instead.',
  BB_PAGE_NO_TEXT:'There is no readable text on the selected page. Choose a page with text.',
  BB_PAGE_MISSING:'The selected page does not exist.',
  BB_MOMENT_NO_TEXT:'There is no transcript for the selected interval.',
  BB_READER_CHANGED:'The selection has changed. Select it again in the reader.',
  BB_CONTEXT_LIMIT:'This item does not fit. Shorten the selection or remove an attachment.',
  BB_SELECTION_LIMIT:'The selected excerpt does not fit. Select a shorter passage.',
  BB_FULL_TEXT_REQUIRED:'The complete text will not fit. Choose fewer documents or a smaller range.',
}))
type Preview = ReturnType<typeof useSourcePreview>
const reasonFor = (code?:string | null) => reasons.get(code ?? '') ?? 'Not available. Remove it or change the focus.'

/** Problems of attached files, by file. They are written on the file, not above the message field. */
export function fileProblems(parts:ReturnType<typeof buildInput>, preview:Preview) {
  return new Map((preview.data?.sources ?? []).flatMap(row => {
    const id = row.kind === 'attachment' && row.state !== 'included' ? parts.files[row.index]?.id : undefined
    return id ? [[id,{bad:row.state !== 'partial',text:row.state === 'partial' ? 'Only part of it fits.' : reasonFor(row.reason)}] as const] : []
  }))
}

export function sourceWarning(parts:ReturnType<typeof buildInput>, preview:Preview) {
  if (parts.limit) {return parts.limit}
  const rows = preview.data?.sources ?? []
  const notices = rows.flatMap(row => {
    if (row.state === 'included' || row.kind === 'attachment') {return []}
    const name = row.kind === 'mention' ? parts.references[row.index]?.title : 'Pinned quote'
    if (!name) {return []}
    if (row.state === 'partial') {
      const where = row.from_seg ? ' Continue at segment ' + row.from_seg +
        (row.start_char ? ', character ' + (row.start_char+1) : '') + '.' : ''
      return [name + ' — only part fits.' + where]
    }
    return [name + ' — ' + reasonFor(row.reason)]
  })
  if (preview.problem && !rows.some(s => s.state==='unavailable' || s.state==='omitted')) {
    notices.push(preview.problem)
  }
  return [...new Set(notices)].join(' ')
}

import { useEffect, useRef, useState } from 'react'
import { api, Icon, invalidate } from '../core'
import { AnimalLoader } from '../shared/AnimalLoader'
import type { BbChatSnapshot } from '../types'
import type { Choice } from './Picker'
import { blank, draftStore, offerDrafts, populated } from './drafts'
import { engines } from './models'
import { useNewDraftKey, useOpenChat } from '../chats/beside'

declare global {
  interface WindowEventMap {
    'paper:continuation': CustomEvent<{chatId:string,nextChatId:string}>
  }
}

interface Props {
  chat:BbChatSnapshot
  choice:Choice
  destination?:string
  accountId?:string
  accountRevision?:string|null
  verified:boolean
  busy:boolean
  onStop?:()=>void
  close:()=>void
  lock:(busy:boolean)=>void
}
const noFiles: Array<string> = []
export function Continuation({chat, choice, destination, accountId, accountRevision, verified, busy, onStop, close, lock}: Props) {
  const recipient = JSON.stringify([choice.engine, choice.model, destination, accountId, accountRevision])
  const [picked,choose] = useState<{recipient:string; files:Array<string>}>()
  if (picked && picked.recipient !== recipient) {choose(undefined)}
  const sharedFiles = picked?.files ?? noFiles
  const [current,result] = useState<{version:string;text:string;plainVersion?:string;
    files?:Array<{id:string;name:string}>; selected:Array<string>; updated:string}>()
  const [previewError,failPreview] = useState('')
  const [changeError,fail] = useState('')
  const error = previewError || changeError
  const preview = !previewError && current?.selected === sharedFiles && current.updated === chat.updated_at ? current : undefined
  const [attempt,retry] = useState(0)
  const [working,wait] = useState(false)
  const live = useRef(true)
  const open = useOpenChat()
  const draftKey = useNewDraftKey()
  const retained = useRef<{key:string,id:string}>()
  const blocked = busy || chat.state === 'answering' || chat.waiting_for_user
  useEffect(() => {
    live.current = true
    return () => {live.current = false}
  }, [])
  useEffect(() => {
    let active = true
    if (blocked || chat.archived) {return}
    async function load() {
      await Promise.resolve()
      if (!active) {return}
      failPreview('')
      const response = await api.bbChat?.({op:'previewContinuation',chatId:chat.id,...(sharedFiles.length && {sharedFiles})})
      if (!active) {return}
      if (response?.kind === 'continuation') {result({...response,selected:sharedFiles,updated:chat.updated_at})}
      else {failPreview(response?.kind === 'error' ? response.message : 'Unable to verify the current history.')}
    }
    void load().catch(() => {if (active) {failPreview('Could not load the history.')}})
    return () => {active = false}
  }, [chat.id, chat.archived, chat.updated_at, blocked, attempt, sharedFiles])
  const agent = engines[choice.engine]
  async function start(includeHistory:boolean) {
    if (working || !verified || !preview || chat.archived || blocked) {return}
    const version = includeHistory ? preview.version : preview.plainVersion ?? preview.version
    const key = JSON.stringify([choice,recipient,version,includeHistory,includeHistory && sharedFiles])
    const requestId = retained.current?.key === key ? retained.current.id : crypto.randomUUID()
    retained.current = {key,id:requestId}
    wait(true)
    lock(true)
    fail('')
    try {
      const response = await api.bbChat?.({op:'continueWith',chatId:chat.id,requestId,providerId:agent.id,model:choice.model,
        reasoning:choice.effort,version,includeHistory,...(includeHistory && sharedFiles.length && {sharedFiles}),
        ...(accountRevision !== undefined && {accountRevision})})
      if (response?.kind === 'error' && (response.code === 'BB_ACCOUNT_CHANGED' || response.code === 'BB_ACCOUNT_UNAVAILABLE')) {
        choose(undefined)
        invalidate('settings:accounts')
      }
      if (response?.kind !== 'forked') {throw new Error(response?.kind === 'error' ? response.message : 'The agent did not change.')}
      await offerDrafts(chat.id,response.chatId)
      invalidate('chats')
      if (!live.current) {return}
      open(response.chatId)
      window.dispatchEvent(new CustomEvent('paper:continuation',{detail:{chatId:chat.id,nextChatId:response.chatId}}))
      close()
    } catch (error) {fail(error instanceof Error ? error.message : 'The agent did not change.')}
    finally {wait(false);lock(false)}
  }
  async function separate() {
    if (!verified || working || chat.archived) {return}
    const store = draftStore(draftKey)
    await store.load()
    const {current,recovered,pending} = store.read()
    if (!live.current) {return}
    if (pending) {fail('Wait for your first message in New chat to finish.'); return}
    store.patch({choice,current:blank,focus:undefined,recovered:populated(current) ? [current,...recovered] : recovered})
    open()
    close()
  }
  return <section className="pk-continue" aria-label="Change agent">
    <strong>Continue with {[agent.name,destination].filter(Boolean).join(' · ')}</strong>
    <p>{verified ? [choice.model,choice.effort].filter(Boolean).join(' · ') : 'Choose an available model first.'}</p>
    {blocked ? <p role="status">Wait for the answer or stop it first. Pending decisions stay here.
      {onStop && !chat.waiting_for_user && <button type="button" className="btn line sm" onClick={onStop}>Stop answer</button>}</p> :
      <><p>Earlier messages stay on your screen. With history, SKAZ adds the text below to your next message
        (up to 12 messages and 12,000 characters). Without history, SKAZ skips that text and all file permissions.
        Chat search can still find this conversation if enabled. Memory and library settings still apply.</p>
      {!!current?.files?.length && <fieldset className="pk-continue__files" disabled={!preview && !error || working}>
        <legend>Allow reading selected files with history</legend>
        <p>The preview shows file names and IDs. {agent.name} can open selected files separately.
          Earlier replies may still quote other files.</p>
        {current.files.map(file => <label key={file.id}>
          <input type="checkbox" checked={sharedFiles.includes(file.id)} onChange={event => {
            fail('')
            const files = event.currentTarget.checked ? [...sharedFiles,file.id] : sharedFiles.filter(id => id !== file.id)
            choose({recipient, files})
          }}/>{file.name}
        </label>)}
      </fieldset>}
      {preview ? <details>
        <summary className="chat-disclosure"><Icon name="chevron-right" size={14}/>
          <span>Review the exact text · {preview.text.length.toLocaleString()} characters</span></summary>
        <pre>{preview.text || 'No history available.'}</pre></details> : !error && <span role="status"><AnimalLoader size="inline"/> Checking history…</span>}</>}
    {error && <p role="alert">{error} <button type="button" className="btn ghost sm"
      onClick={() => {fail('');result(undefined);choose(undefined);retry(attempt+1)}}>Refresh</button></p>}
    <div className="pk-continue__buttons">
      <button type="button" className="btn fill sm" disabled={!verified || !preview?.text || working || !!blocked}
        onClick={() => void start(true)}>Continue with history</button>
      <button type="button" className="btn line sm" disabled={!verified || !preview || working || !!blocked}
        onClick={() => void start(false)}>Continue without history</button>
      <button type="button" className="btn line sm" disabled={!verified || working || chat.archived} onClick={() => void separate()}>Start separate chat</button>
      <button type="button" className="btn ghost sm" disabled={working} onClick={close}>Cancel</button>
    </div>
  </section>
}

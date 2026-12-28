// r053-paper/src/js/chat53.js · questionHTML, questionDoneHTML and q53-pick.
// Live cards resolve BB requests. A later choice is a new, ordinary user turn.
import { useLayoutEffect, useRef, useState } from 'react'
import { Icon, report } from '../core'
import { isElement } from '../shared/dom'
import type { KbQuestionPart } from '../types'

export type FollowUp = (answer: string, requestId?: string) => Promise<void>

export function ClosedQuestion({ part, who, send }: {
  part: Omit<KbQuestionPart, 'engine'>; who: string; send?: FollowUp
}) {
  const [picking, setPicking] = useState(false)
  const [sending, setSending] = useState(false)
  const [chosen, setChosen] = useState('')
  const [text, setText] = useState('')
  const card = useRef<HTMLElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const focusBack = useRef(false)
  useLayoutEffect(() => {
    if (picking && card.current) {
      card.current.focus({preventScroll:true})
      card.current.scrollIntoView({block:'center', behavior:'instant'})
    }
    else if (focusBack.current) {button.current?.focus(); focusBack.current = false}
  }, [picking])
  const state = chosen ? 'answered' : part.status
  const canPick = state === 'superseded' && !!part.options.length
  async function pick(value: string) {
    if (!value || sending || !send || !canPick) {return}
    setSending(true)
    try { await send(value); setChosen(value); setPicking(false) }
    catch (error) {report(error)}
    finally {setSending(false)}
  }
  if (canPick && picking && (send || sending)) {
    const rows = [...part.options].sort((a,b) => Number(b.recommended) - Number(a.recommended))
    return <section className="q53" ref={card} tabIndex={0} aria-label={who + ' asks: ' + part.question}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.repeat || e.metaKey || e.ctrlKey || e.altKey || sending) {return}
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          focusBack.current = true
          setPicking(false)
        } else if (isElement(e.target) && !e.target.closest('input') && /^[1-4]$/.test(e.key)) {
          const option = rows[Number(e.key) - 1]
          if (option) { e.preventDefault(); e.stopPropagation(); void pick(option.label) }
        }
      }}>
      <div className="q53__eyebrow">{who} asked · your pick goes to {who} as a new message</div>
      <b className="q53__title">{part.question}</b>
      <ol className="q53__opts" aria-label="Options">{rows.map((o, i) => <li key={i}>
        <button type="button" className="q53__opt" data-act="q53" data-v={'opt:' + part.options.indexOf(o)}
          aria-keyshortcuts={String(i + 1)} disabled={sending || !send} onClick={() => void pick(o.label)}>
          <kbd className="q53__n">{i + 1}</kbd>
          <span className="q53__t"><span className="q53__l">{o.label}
            {o.recommended && <span className="q53__rec">recommended</span>}</span>
            {o.description && <span className="q53__d">{o.description}</span>}</span>
          <Icon name="arrow-right" className="q53__go" />
        </button>
      </li>)}</ol>
      {part.allow_other && <form className="q53__other" data-q53-other="" onSubmit={e => {
        e.preventDefault()
        void pick(text.trim())
      }}><Icon name="pencil" />
        <input type="text" placeholder="Other answer…" aria-label="Other answer" maxLength={2000}
          disabled={sending || !send} value={text} onChange={e => setText(e.target.value)} /><kbd aria-label="Enter"><Icon name="corner-down-left" size={12}/></kbd>
      </form>}
      <p className="q53__hint">{rows.length > 1 && '1–' + Math.min(4, rows.length) + ' to pick · '}your next message also answers it</p>
    </section>
  }
  return <div className="call q53-done" data-state={state === 'cancelled' ? 'stopped' : 'ok'}
    role="group" aria-label={who + ' asked: ' + part.question}>
    <span className="call__ic"><Icon name="circle-help" /></span>
    <span className="call__lb">{who} asked <q>{part.question}</q>{' '}
      {state === 'answered' ? <span className="q53-done__a"><span className="call__note">You chose</span> <b>{chosen || part.answer}</b></span>
        : state === 'superseded' ? <><span className="call__note">You wrote your own message</span>
          {canPick && send && <button type="button" ref={button} className="q53__pick" data-act="q53-pick"
            onClick={() => setPicking(true)}>Pick an option</button>}</>
        : <span className="call__note">{state === 'cancelled' ? 'Cancelled' : 'Pending'}</span>}
    </span>
  </div>
}

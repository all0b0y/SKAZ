import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { Icon, toast } from '../core'
import type { AgentPlan, PlanStep } from '../types'
import { isDone, nowStep, plural, summary as planSummary } from './reference.js'
import type { DraftStore } from './drafts'
import { engines, isEngine } from './models'

interface Row extends PlanStep {
  id: string
  original: string
  step: number | null
  removed?: boolean
  moved?: boolean
  sent?: boolean
}
export interface Edits { turnId?: string, ended: boolean, seq: number, rows: Array<Row> }
const changed = (r: Row) => r.removed || !r.step || r.moved || r.text !== r.original

function initial(plan: AgentPlan, ended: boolean): Array<Row> {
  return plan.steps.map((item, index) => ({ ...item, id: 's' + index, original: item.text, step: index + 1,
    status: ended && item.status === 'in_progress' ? 'pending' : item.status }))
}

function stepMark(row: Row, waiting = false) {
  if (row.status === 'completed') {return 'done'}
  if (row.status === 'failed') {return 'failed'}
  if (row.status === 'in_progress') {return waiting ? 'wait' : 'run'}
  return 'todo'
}

function badge(row: Row, index: number, waiting = false) {
  const mark = stepMark(row, waiting)
  return <span className={'pl53-m' + (mark === 'todo' ? ' tnum' : '')} data-st={row.removed ? 'rm' : mark}>
    {row.removed ? '–' : mark === 'done' ? <Icon name="check"/> : mark === 'failed' ? <Icon name="x"/> : mark === 'todo' ? index + 1 : <i/>}
  </span>
}

/** A completed answer owns a read-only copy of its plan inside the work disclosure. */
export function PlanHistory({ plan }: { plan: AgentPlan }) {
  const rows = initial(plan, true)
  const summary = planSummary({ stopped: true, steps: rows.map(row => ({ row, st: stepMark(row) })) })
  return <section aria-label="Plan">
    <div className="pl53-h"><b>Plan</b><span className="tnum">{summary}</span></div>
    <ol className="pl53-l" aria-label="Plan steps">{rows.map((row, index) =>
      <li className="pl53-r" data-st={stepMark(row)} key={row.id}>
        {badge(row, index)}<span className="pl53-t">{row.text}</span>
        {row.status === 'failed' && <span className="pl53-f">failed</span>}
      </li>)}</ol>
  </section>
}

// This envelope is the wire grammar accepted by the BB steer path. Step numbers refer to the unedited plan.
function envelope(rows: Array<Row>) {
  const commands = []
  let previous: string | null = null
  for (const row of rows) {
    const source = 'step ' + row.step + ' ' + JSON.stringify(row.original)
    const position = previous === null ? ' at the start' : ' after ' + JSON.stringify(previous)
    if (row.removed) { commands.push('Remove ' + source); continue }
    if (!row.step) {commands.push('Add ' + JSON.stringify(row.text) + position)}
    else {
      if (row.moved) {commands.push('Move ' + source + position)}
      if (row.text !== row.original) {commands.push('Reword ' + source + ' to ' + JSON.stringify(row.text))}
    }
    previous = row.text
  }
  return commands.length ? ['[SKAZ plan changes]', ...commands,
    'Please update the plan with your planning tool and follow the revised steps.'].join('\n') : ''
}

// Keep outstanding changes while the agent advances. Never apply an edit by a stale index.
function rebase(edits: Edits, plan: AgentPlan) {
  if (!edits.rows.some(changed)) {return {}}
  const current = initial(plan, edits.ended)
  const linked = edits.rows.filter(r => r.step)
  if (linked.length !== current.length || linked.some(r => !r.step || current[r.step - 1]?.text !== r.original)) {
    return {notice:'The agent replaced the plan. Check the new steps before sending changes.'}
  }
  const fixed = current.filter(r => r.status !== 'pending')
  const rows = edits.rows.filter(r => !r.step || current[r.step - 1]?.status === 'pending')
  // A failed step need not be at the start. Keep fixed steps at the agent's original positions.
  for (const row of fixed) {
    if (row.step) {rows.splice(row.step - 1, 0, row)}
  }
  const skipped = fixed.some(r => linked.some(old => old.step === r.step && changed(old)))
  return {next:{...edits, seq:plan.sourceSeq, rows},
    notice:skipped ? 'A step has already started. Its edits were skipped.' : undefined}
}

export function usePlan(plan: AgentPlan | undefined, busy: boolean, store?: DraftStore) {
  const [edits, set] = useState<Edits|undefined>(() => store?.read().plan)
  const [notice, notify] = useState<{text:string}>()
  // On reopening the field can mount before its first plan snapshot.
  const [seen, markSeen] = useState(!!plan)
  if (plan && !seen) {markSeen(true)}
  const loading = !plan && !seen
  // Never send a queued edit against another turn, even when its steps and sequence are identical.
  if (!loading && edits && (!plan || edits.turnId !== plan.turnId || edits.ended !== (!busy || !!plan.ended))) {
    set(undefined)
    if (edits.rows.some(changed)) {notify({text:'The active plan changed. Your earlier edits cannot be applied to this turn.'})}
  } else if (edits && plan && edits.seq !== plan.sourceSeq) {
    const update = rebase(edits,plan)
    set(update.next)
    if (update.notice) {notify({text:update.notice})}
  }
  useEffect(() => {if (notice) {toast(notice.text)}},[notice])
  const rows = edits?.seq === plan?.sourceSeq ? edits?.rows : undefined
  const message = rows ? envelope(rows) : ''
  useLayoutEffect(() => {
    if (store && !loading) {store.patch({plan:message ? edits : undefined})}
  }, [store,edits,message,loading])
  function accepted() {
    if (store && store.read().plan === edits) {store.patch({plan:undefined});void store.flush()}
    if (rows && plan && edits) {set(old => old !== edits ? old : { ...edits, rows: rows.filter(r => !r.removed)
      .map((r, i) => ({ status: r.status, text: r.text, id: r.id, original: r.text, step: i + 1, sent: !!changed(r) })) })}
  }
  return { rows, set, message, accepted }
}

function StepEditor({ row, position, finish }: { row?: Row, position: number, finish: (value: string) => void }) {
  const done = useRef(false)
  const commit = (text: string) => {
    if (done.current) {return}
    done.current = true
    finish(text.trim())
  }
  return <input className="pl53-in" data-pl53-in={row?.id ?? 'new'} aria-label={row ? 'Step ' + position : 'New step'}
    autoFocus defaultValue={row?.text} placeholder={row ? undefined : 'What should the agent also do?'}
    onFocus={e => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) {return}
      e.preventDefault()
      e.stopPropagation()
      commit(e.key === 'Enter' ? e.currentTarget.value : '')
    }}
    onBlur={e => commit(e.relatedTarget && e.relatedTarget === e.currentTarget.closest('.pl53-inside')?.querySelector('[data-act=pl53-discard]') ? '' : e.currentTarget.value)} />
}

interface Props {
  plan: AgentPlan
  rows?: Array<Row>
  set: (value?: Edits) => void
  busy: boolean
  waiting: boolean
  stopped: boolean
}

export const Plan = memo(function Plan({ plan, rows: draft, set, busy, waiting, stopped }: Props) {
  const ended = !busy || !!plan.ended
  const rows = draft ?? initial(plan, ended)
  const [edit, setEdit] = useState('')
  const [open, show] = useState(false)
  const [drag, setDrag] = useState('')
  const [over, setOver] = useState('')
  const pinned = useRef(false)
  const host = useRef<HTMLDivElement>(null)
  const timer = useRef<number>(0)
  const seq = useRef(Math.max(0,...rows.map(row => /^n\d+$/u.test(row.id) ? Number(row.id.slice(1)) : 0)))
  const visible = rows.filter(r => !r.removed)
  const n = rows.filter(changed).length
  const mark = (r: Row) => stepMark(r, waiting)
  const view = {steps: rows.map(row => ({row,st:mark(row),rm:row.removed})),stopped:ended}
  const finished = isDone(view)
  const current = nowStep(view)?.row
  const summary = planSummary(view)
  const count = plural(n,'change','changes')
  const lock = (value: boolean) => { window.clearTimeout(timer.current); pinned.current = value; show(value) }
  const update = (next: Array<Row>) => { lock(true); set({ turnId: plan.turnId, ended, seq: plan.sourceSeq, rows: next }) }
  const write = (id: string, value: string) => {
    setEdit('')
    if (!value) {return}
    if (id === 'new') {update([...rows, { id: 'n' + (++seq.current), text: value, original: value, step: null, status: 'pending' }])}
    else {update(rows.map(r => r.id === id && r.status === 'pending' ? { ...r, text: value } : r))}
  }
  const remove = (row: Row, removed: boolean) => {
    update(!row.step ? rows.filter(r => r !== row) : rows.map(r => r === row ? { ...r, removed } : r))
  }
  const move = (id: string, before: string | undefined) => {
    const from = rows.findIndex(r => r.id === id)
    const currentRow = rows[from]
    if (before === id || !currentRow || currentRow.status !== 'pending' || currentRow.removed) {return}
    const sorted = rows.filter(r => r.id !== id)
    const to = before ? sorted.findIndex(r => r.id === before) : sorted.length
    if (to < 0 || from === to || rows.slice(Math.min(to, from), Math.max(to, from) + 1).some(r => r.status !== 'pending')) {return}
    sorted.splice(to, 0, { ...currentRow, moved: !!currentRow.step })
    const ids = sorted.flatMap(r => r.step && !r.removed ? [r.step] : [])
    const reordered = ids.some((id, i) => i > 0 && id < (ids[i - 1] ?? 0))
    update(reordered ? sorted : sorted.map(r => ({ ...r, moved: false })))
  }
  const drags = (before?: string) => ({
    onDragOver(e: DragEvent) {
      if (!drag) {return}
      e.preventDefault()
      setOver(before ?? '')
    },
    onDrop(e: DragEvent) {
      if (!drag) {return}
      e.preventDefault()
      move(drag, before)
      setDrag('')
      setOver('')
    },
  })
  useEffect(() => () => window.clearTimeout(timer.current), [])
  // Hover can open the plan while a Finder row still owns keyboard focus.
  // Handle Escape before that row consumes it, leaving editors and menus alone.
  useLayoutEffect(() => {
    if (!open) {return}
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing &&
        !document.querySelector('.pop, .dialog, .pl53-in:focus, .pinbar ~ .cmp .cmp__field:focus')) {
        e.preventDefault()
        lock(false)
        host.current?.querySelector<HTMLButtonElement>('.pl53-strip')?.focus()
      }
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [open])
  const indexes = new Map(visible.map((row,i) => [row,i]))
  return <div ref={host} className="pl53-inside" data-open={open}
    onPointerEnter={e => {
      window.clearTimeout(timer.current)
      if (!open && e.pointerType !== 'touch') {timer.current = window.setTimeout(() => show(true), 160)}
    }}
    onPointerLeave={() => {
      window.clearTimeout(timer.current)
      if (!pinned.current && !edit && !drag) {timer.current = window.setTimeout(() => {
        if (!pinned.current && !host.current?.contains(document.activeElement)) {show(false)}
      }, 320)}
    }}>
    <button type="button" className="pl53-strip" data-act="pl53-toggle" aria-expanded={open}
      aria-label={'Plan, ' + summary + (n ? ', ' + count + ' not sent' : '')} onClick={() => lock(!open)}>
      {current ? badge(current, visible.indexOf(current), waiting) : <span className="pl53-m" data-st="done"><Icon name="check"/></span>}
      <b>Plan</b><span className="tnum m">{summary}</span>
      <span className="cur">{!finished && !ended && current?.text}</span>
      <span className="by">{isEngine(plan.agent) ? engines[plan.agent].name : 'Claude Code'} · {new Date(plan.updated_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</span>
      {!!n && <span className="pl53-f">{count}</span>}<Icon name="chevron-down" className="chev"/>
    </button>
    <div className="pl53-fold"><div ref={el => { if (el) {el.inert = !open} }}>
      <ol className="pl53-l" aria-label="Plan steps">
        {rows.map(row => {
          const i = indexes.get(row) ?? 0
          const enabled = row.status === 'pending' && !stopped
          const editable = enabled && !row.removed
          const start = () => { lock(true); setEdit(row.id) }
          const flag = row.status === 'failed' ? 'failed' : !row.step ? 'new' : row.text !== row.original ? 'edited' : row.moved ? 'moved' : row.sent ? 'sent' : ''
          if (editable && edit === row.id) {return <li className="pl53-r" data-st="todo" data-id={row.id} key={row.id} data-editing="true">
            {badge(row, i)}<StepEditor row={row} position={i + 1} finish={value => write(row.id, value)}/></li>}
          return <li className="pl53-r" data-st={mark(row)} data-id={row.id} data-rm={row.removed || undefined}
            key={row.id} draggable={editable || undefined} data-drag={row.id === drag || undefined} data-over={over === row.id ? 'before' : undefined}
            onDragStart={e => { if (editable) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', row.text); setDrag(row.id) } }}
            onDragEnd={() => { setDrag(''); setOver('') }} {...(editable ? drags(row.id) : {})}
            onKeyDown={e => {
              if (editable && e.altKey && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
                e.preventDefault()
                if (e.key === 'ArrowUp' && i > 0) {move(row.id, visible[i - 1]?.id)}
                if (e.key === 'ArrowDown' && i < visible.length - 1) {move(row.id, visible[i + 2]?.id)}
              }
            }}>
            {badge(row, i, waiting)}
            <span className="pl53-t" data-act={editable ? 'pl53-edit' : undefined} data-id={row.id} onClick={editable ? start : undefined}>{row.text}</span>
            {!row.removed && (mark(row) === 'wait' ? <span className="pl53-w">waiting for you</span> : flag && <span className="pl53-f">{flag}</span>)}
            {enabled && (row.removed ? <button type="button" className="pl53-undo" data-act="pl53-undo" data-id={row.id} onClick={() => remove(row, false)}>Undo</button>
              : <span className="pl53-a">
                <button type="button" className="ib xs" data-act="pl53-edit" data-id={row.id} aria-label={'Reword step ' + (i + 1)} data-tip="Reword" onClick={start}><Icon name="pencil"/></button>
                <button type="button" className="ib xs" data-act="pl53-rm" data-id={row.id} aria-label={'Remove step ' + (i + 1)} data-tip="Remove" onClick={() => remove(row, true)}><Icon name="x"/></button>
                <span className="pl53-grip" aria-hidden="true" title="Drag to reorder · Alt + Up or Alt + Down"/>
              </span>)}
          </li>
        })}
        {!finished && !stopped && (edit === 'new' ? <li className="pl53-r" data-st="todo" data-editing="true" key="new">
          <span className="pl53-m" data-st="todo"><Icon name="plus"/></span>
          <StepEditor position={visible.length + 1} finish={value => write('new', value)}/></li>
          : <li className="pl53-add" {...drags()}><button type="button" data-act="pl53-add" onClick={() => { lock(true); setEdit('new') }}>
            <Icon name="plus"/><span>Add a step</span></button></li>)}
      </ol>
      {n ? <div className="pl53-ft"><span>{count}</span><span className="sp"/>
        <button type="button" className="btn ghost sm" data-act="pl53-discard" onClick={() => { setEdit(''); set(undefined) }}>Discard</button>
        <span className="pl53-kbd"><Icon name="corner-down-left"/>sends them{busy && ' after this step'}</span>
      </div> : rows.some(r => r.sent) ? <div className="pl53-ft m">Sent. The agent reads it after its current step.</div>
        : !finished && !stopped && <div className="pl53-ft m">Steps not started yet can be changed. {busy ? 'The agent reads changes after its current step.' : 'Changes go to the agent as a message.'}</div>}
    </div></div>
  </div>
})

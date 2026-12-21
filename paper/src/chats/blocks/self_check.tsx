import { lazy, Suspense, useRef, useState } from 'react'
import { Icon, invalidate, Popover, report, send, toast } from '../../core'
import { useShelf } from '../../study/Shelf'
import { AnimalLoader } from '../../shared/AnimalLoader'
import type { KbSelfCheckBlock } from '../../types'
import type { BlockProps } from './types'

const NewDeck = lazy(() => import('../../study/NewDeck'))

// Mount the same paginated deck shelf as Study only on an explicit click.
function DeckOptions({ select, create, busy }: {
  select: (id: string) => void; create: () => void; busy: boolean
}) {
  const shelf = useShelf('decks')
  return <>
    <div className="pop__sec">Add to a deck</div>
    {shelf.rows.map(deck => <button type="button" className="mi" key={deck.page_id} disabled={busy}
      onClick={() => select(deck.page_id)}><Icon name="layers" /><span className="t">{deck.title}</span></button>)}
    {shelf.tail}
    {!shelf.ready && !shelf.error && <div role="status" className="pop__sec"><AnimalLoader size="icon"/> Loading…</div>}
    {shelf.ready && !shelf.rows.length && <button type="button" className="mi" onClick={create}>
      <Icon name="plus" /><span className="t">New deck</span>
    </button>}
  </>
}

function AddCard({ block }: { block: KbSelfCheckBlock }) {
  const [anchor, setAnchor] = useState<HTMLElement>()
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [added, setAdded] = useState(false)
  const sending = useRef(false)
  async function add(id: string) {
    const correct = block.options[block.answer]
    if (sending.current || !correct || added) {return}
    sending.current = true
    setBusy(true)
    try {
      await send('POST', '/kb/paper/study/decks/' + encodeURIComponent(id) + '/cards', {
        question: block.question, answer: correct + ' — ' + block.why,
      })
      setAdded(true)
      setAnchor(undefined)
      invalidate('study')
      toast('Card added', 'ok')
    } catch (error) {
      report(error)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  return <>
    <button type="button" className="btn sm" style={{ marginTop: 10, display: 'flex' }}
      disabled={busy || added} onClick={event => setAnchor(event.currentTarget)}>
      {added ? 'Card added' : 'Add to a deck'}
    </button>
    {anchor && !creating && <Popover anchor={anchor} label="Add to a deck" onClose={() => setAnchor(undefined)}>
      <DeckOptions busy={busy} select={id => void add(id)} create={() => setCreating(true)} />
    </Popover>}
    {creating && <Suspense fallback={<span role="status"><AnimalLoader size="inline"/> Loading…</span>}>
      <NewDeck onClose={() => setCreating(false)} />
    </Suspense>}
  </>
}

// r054, F6. The correct answer and the explanation appear together after a choice.
export default function SelfCheck({ block, refs }: BlockProps<'self_check'>) {
  const [selected, choose] = useState<number>()
  return <>
    <div className="b54-h"><h4>{block.question}</h4></div>
    <div className="b54-sc">
      {block.options.map((option, index) => {
        const right = index === block.answer
        const result = selected === undefined ? undefined : right ? 'yes' : selected === index ? 'no' : ''
        return <button type="button" className="o" data-ok={right ? '1' : undefined} data-r={result}
          key={option} onClick={() => choose(index)} aria-pressed={selected === index}>
          <span>{String.fromCharCode(65 + index)}</span><span>{option}</span>
          <span>{result === 'yes' ? 'Right' : result === 'no' ? 'Your answer' : ''}</span>
        </button>
      })}
      <div className="why" hidden={selected === undefined} aria-live="polite">
        {selected !== undefined && <>{block.why} {refs(block)} <AddCard block={block} /></>}
      </div>
    </div>
  </>
}

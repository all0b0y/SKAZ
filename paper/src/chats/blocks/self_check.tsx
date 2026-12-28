import { useMemo, useRef, useState } from 'react'
import { Icon, invalidate, Popover, report, send, toast } from '../../core'
import { useShelf } from '../../study/Shelf'
import { AnimalLoader } from '../../shared/AnimalLoader'
import { CanvasPreferences, checkIdentity } from '../canvas/preferences'
import { useCanvasTurnId } from '../canvas/state'
import type { BlockProps } from './types'

type Props = BlockProps<'self_check'> & {chatId?: string}
type Stored = {preferences?: CanvasPreferences}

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
    {shelf.ready && !shelf.rows.length && <button type="button" className="mi" disabled={busy} onClick={create}>
      <Icon name="plus" /><span className="t">New deck</span>
    </button>}
  </>
}

function AddCard({ block, part, preferences }: Pick<Props, 'block' | 'part'> & Stored) {
  const [anchor, setAnchor] = useState<HTMLElement>()
  const [busy, setBusy] = useState(false)
  const [added, setAdded] = useState(() => preferences?.read('added')?.[0] === 1)
  const sending = useRef(false)
  async function add(id?: string) {
    const correct = block.options[block.answer]
    if (sending.current || !correct || added) {return}
    sending.current = true
    setBusy(true)
    try {
      const citations = block.src.flatMap(index => {
        const source = part.sources[index]
        if (source?.type !== 'cite' || !source.citation.available) {return []}
        const {material_id, seg, quote} = source.citation
        return [{material_id, seg, ...(quote && {quote})}]
      })
      const path = '/kb/paper/study/decks'
      await send('POST', id ? path + '/' + encodeURIComponent(id) + '/cards' : path, {
        ...(!id && {title: 'Cards from chats'}),
        question: block.question, answer: correct + ' — ' + block.why,
        ...(citations.length > 0 && {citations}),
      })
      preferences?.write('added', [1])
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
    {anchor && <Popover anchor={anchor} label="Add to a deck" onClose={() => setAnchor(undefined)}>
      <DeckOptions busy={busy} select={id => void add(id)} create={() => void add()} />
    </Popover>}
  </>
}

// r054, F6. The correct answer and the explanation appear together after a choice.
export default function SelfCheck(props: Props) {
  const {chatId, part, block} = props
  const identity = checkIdentity(useCanvasTurnId(), part.id, block)
  const preferences = useMemo(() => chatId ? new CanvasPreferences(chatId, identity, 'check') : undefined,
    [chatId, identity])
  return <Question key={JSON.stringify([chatId, identity])} {...props} preferences={preferences}/>
}

function Question({ block, part, refs, preferences }: Props & Stored) {
  const [selected, choose] = useState(() => {
    const saved = preferences?.read('selected')?.[0]
    return saved !== undefined && Number.isInteger(saved) && block.options[saved] !== undefined ? saved : undefined
  })
  function select(index: number) {
    preferences?.write('selected', [index])
    choose(index)
  }
  return <>
    <div className="b54-h"><h4>{block.question}</h4></div>
    <div className="b54-sc">
      {block.options.map((option, index) => {
        const right = index === block.answer
        const result = selected === undefined ? undefined : right ? 'yes' : selected === index ? 'no' : ''
        return <button type="button" className="o" data-ok={selected !== undefined && right ? '1' : undefined} data-r={result}
          key={option} onClick={() => select(index)} aria-pressed={selected === index}>
          <span>{String.fromCharCode(65 + index)}</span><span>{option}</span>
          <span>{result === 'yes' ? 'Right' : result === 'no' ? 'Your answer' : ''}</span>
        </button>
      })}
      <div className="why" hidden={selected === undefined} aria-live="polite">
        {selected !== undefined && <>{block.why} {refs(block)} <AddCard block={block} part={part} preferences={preferences} /></>}
      </div>
    </div>
  </>
}

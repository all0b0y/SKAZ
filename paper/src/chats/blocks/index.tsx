import { useState } from 'react'
import { Icon, report, toast } from '../../core'
import type { KbAnswerBlockPart } from '../../types'
import { copy } from '../model'
import type { Block, Evidence } from './types'
import Compare from './compare'
import ProsCons from './pros_cons'
import Verdict from './verdict'
import Timeline from './timeline'
import Steps from './steps'
import CauseChain from './cause_chain'
import Definition from './definition'
import ConceptCards from './concept_cards'
import Hierarchy from './hierarchy'
import Glossary from './glossary'
import KeyNumbers from './key_numbers'
import Chart from './chart'
import Quote from './quote'
import Disagreement from './disagreement'
import ActionItems from './action_items'
import LineChart from './line_chart'
import Formula from './formula'
import DataTable from './data_table'
import PageRegion from './page_region'
import Moment from './moment'
import SelfCheck from './self_check'
import Gaps from './gaps'
import { ReadyCanvas } from '../canvas'
import './blocks.css'

type Props = {
  part: KbAnswerBlockPart
  refs: (item: Evidence) => React.ReactNode
  chatId?: string
}

function Content({ block, part, refs }: Props & { block: Block }) {
  const shared = { part, refs }
  switch (block.kind) {
    case 'compare': return <Compare block={block} {...shared} />
    case 'pros_cons': return <ProsCons block={block} {...shared} />
    case 'verdict': return <Verdict block={block} {...shared} />
    case 'timeline': return <Timeline block={block} {...shared} />
    case 'steps': return <Steps block={block} {...shared} />
    case 'cause_chain': return <CauseChain block={block} {...shared} />
    case 'definition': return <Definition block={block} {...shared} />
    case 'concept_cards': return <ConceptCards block={block} {...shared} />
    case 'hierarchy': return <Hierarchy block={block} {...shared} />
    case 'glossary': return <Glossary block={block} {...shared} />
    case 'key_numbers': return <KeyNumbers block={block} {...shared} />
    case 'chart': return <Chart block={block} {...shared} />
    case 'quote': return <Quote block={block} {...shared} />
    case 'disagreement': return <Disagreement block={block} {...shared} />
    case 'action_items': return <ActionItems block={block} {...shared} />
    case 'line_chart': return <LineChart block={block} {...shared} />
    case 'formula': return <Formula block={block} {...shared} />
    case 'data_table': return <DataTable block={block} {...shared} />
    case 'page_region': return <PageRegion block={block} {...shared} />
    case 'moment': return <Moment block={block} {...shared} />
    case 'self_check': return <SelfCheck block={block} {...shared} />
    case 'gaps': return <Gaps block={block} {...shared} />
    case 'canvas': return <ReadyCanvas block={block} />
  }
}

function appendToDraft(chatId: string | undefined, quote: string) {
  if (!chatId) {return}
  const event = new CustomEvent('paper:attach', { cancelable: true, detail: { chatId, items: [], quote } })
  if (window.dispatchEvent(event)) {toast('The message field is unavailable.')}
}

function Broken({ part, chatId }: Pick<Props, 'part' | 'chatId'>) {
  const [shown, setShown] = useState(false)
  const error = part.error || 'This block could not be displayed.'
  return <div className="b54-br">
    <span>{error}</span>
    {chatId && <button type="button" className="btn sm" onClick={() => appendToDraft(chatId,
      'Please fix this answer block. ' + error + '\n')}>Ask to fix</button>}
    {part.raw && <button type="button" className="btn ghost sm" aria-expanded={shown}
      onClick={() => setShown(value => !value)}>Show data</button>}
    {shown && <pre>{part.raw}</pre>}
  </div>
}

export function AnswerBlock({ part, chatId, refs }: Props) {
  // A drawing part has no kind or rows yet. Keep the reserved space until
  // this answer leaves the screen, including for a short table or error.
  const [reserved] = useState(part.state === 'drawing')
  const { block, markdown } = part
  const drawing = part.state === 'drawing'
  const ready = part.state === 'ready' && block
  const heading = block && !['verdict', 'definition', 'quote', 'self_check'].includes(block.kind) && block.title
  return <figure className={drawing ? 'b54 b54-gh' : 'b54'} data-block={block?.kind} aria-busy={drawing}
    style={reserved ? { minHeight: 180 } : undefined}>
    {drawing ? <>
      <span>Writing an answer block</span>
      <i style={{ width: '88%' }} /><i style={{ width: '96%' }} /><i style={{ width: '62%' }} />
    </> : ready ? <>
      {heading && <div className="b54-h"><h4>{heading}</h4></div>}
      <Content block={block} part={part} refs={refs} />
      {block.kind === 'canvas' && part.hidden > 0 && (
        <p className="cv-hidden-note">{part.hidden} invalid {part.hidden === 1 ? 'component' : 'components'} omitted.</p>
      )}
      {markdown && <div className="b54-acts">
        <button type="button" className="ib xs" aria-label="Copy" data-tip="Copy"
          onClick={() => void copy(markdown).catch(report)}><Icon name="copy" /></button>
        {chatId && <button type="button" className="ib xs" aria-label="Ask about this" data-tip="Ask about this"
          onClick={() => appendToDraft(chatId, '«' + markdown + '»\n')}><Icon name="message-square-quote" /></button>}
      </div>}
    </> : <Broken part={part} chatId={chatId} />}
  </figure>
}

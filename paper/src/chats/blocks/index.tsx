import { useState } from 'react'
import { Icon, report, toast } from '../../core'
import { AnimalLoader } from '../../shared/AnimalLoader'
import type { KbAnswerBlockPart, KbCanvasBlock } from '../../types'
import { useBeside } from '../beside'
import { questionForRepair, repairText } from '../repair'
import { copy, blockText } from '../model'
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
import { ReadyCanvas, RecoveredCanvas } from '../canvas'
import { useCanvasLanguage, useCanvasSession, useCanvasTurnId } from '../canvas/state'
import type { Session } from '../canvas/state'
import './blocks.css'

type Props = {
  part: KbAnswerBlockPart
  refs: (item: Evidence) => React.ReactNode
  chatId?: string
  canvasIndex?: number
  stopped?: boolean
}

function Content({ block, part, refs, canvasIndex, chatId, session }: Props & { block: Block; session: Session }) {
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
    case 'self_check': return <SelfCheck chatId={chatId} block={block} {...shared} />
    case 'gaps': return <Gaps block={block} {...shared} />
    case 'canvas': return <>
      <ReadyCanvas block={block} canvasIndex={canvasIndex} chatId={chatId} blockId={part.id} session={session}
        raw={part.raw} warning={part.error} hidden={part.hidden}/>
      {part.sources.length > 0 && <div className="cv-sources">{refs({src:part.sources.map((_,i)=>i)})}</div>}
    </>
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
  const kind = part.kind ?? part.block?.kind ?? 'answer block'
  const raw = part.raw ?? ''
  const sensitive = kind === 'self_check' || /"(?:type|kind)"\s*:\s*"self_check"/u.test(raw)
  return <div className="b54-br">
    <span>{error}</span>
    {chatId && <button type="button" className="btn sm" onClick={() => appendToDraft(chatId,
      repairText('Please fix this ' + kind + '. ' + error, sensitive ? questionForRepair(raw) : raw))}>Ask to fix</button>}
    {!sensitive && part.raw && <button type="button" className="btn ghost sm" aria-expanded={shown}
      onClick={() => setShown(value => !value)}>Show data</button>}
    {!sensitive && shown && <pre>{part.raw}</pre>}
  </div>
}

/** In a topic of Explore a drawing can stay in the dossier. */
function KeepDrawing({block,ru}:{block:KbCanvasBlock;ru:boolean}) {
  const drawings = useBeside()?.drawings
  const [busy,wait] = useState(false)
  if (!drawings) {return null}
  const kept = drawings.kept(block)
  const label = kept ? (ru ? 'Уже в досье' : 'In the dossier') : ru ? 'Оставить в досье' : 'Keep in the dossier'
  return <button type="button" className="ib xs" data-act="x-keep" aria-label={label} data-tip={label} disabled={busy || kept}
    onClick={() => { wait(true); void drawings.keep(block).catch(report).finally(() => wait(false)) }}><Icon name={kept ? 'check' : 'bookmark-plus'} /></button>
}

function BlockActions({part,chatId,session}:Pick<Props,'part'|'chatId'> & {session:Session}) {
  const ru = useCanvasLanguage() === 'ru'
  const copyLabel = ru ? 'Копировать' : 'Copy'
  const askLabel = ru ? 'Спросить об этом' : 'Ask about this'
  const turnId = useCanvasTurnId()
  const text = () => session.snapshot?.() || blockText(part, chatId, turnId)
  return <div className="b54-acts">
    <button type="button" className="ib xs" aria-label={copyLabel} data-tip={copyLabel}
      onClick={() => void copy(text()).catch(report)}><Icon name="copy" /></button>
    {chatId && <button type="button" className="ib xs" aria-label={askLabel} data-tip={askLabel}
      onClick={() => appendToDraft(chatId, '«' + text() + '»\n')}><Icon name="message-square-quote" /></button>}
    {part.block?.kind === 'canvas' && <KeepDrawing block={part.block} ru={ru}/>}
  </div>
}

export function AnswerBlock({ part, chatId, refs, canvasIndex, stopped }: Props) {
  // A drawing part has no kind or rows yet. Keep the reserved space until
  // this answer leaves the screen, including for a short table or error.
  const [reserved] = useState(part.state === 'drawing')
  const { block, markdown } = part
  const session = useCanvasSession(block?.kind === 'canvas' ? canvasIndex ?? 0 : undefined)
  const drawing = part.state === 'drawing'
  if (drawing && stopped) {return <Broken part={{...part, error:'Block unavailable', raw:null}}/>}
  const ready = part.state === 'ready' && block
  const heading = block && !['verdict', 'definition', 'quote', 'self_check'].includes(block.kind) && block.title
  if (!drawing && !ready && !part.error && part.kind === 'canvas') {
    return <RecoveredCanvas body={part.raw ?? ''} closed={false} canvasIndex={canvasIndex} chatId={chatId} blockId={part.id}/>
  }
  return <figure className={drawing ? 'b54 b54-gh' : 'b54'} data-block={block?.kind} aria-busy={drawing}
    style={reserved ? { minHeight: 180 } : undefined}>
    {drawing ? <>
      <span role="status"><AnimalLoader size="inline"/> Writing an answer block</span>
      <i style={{ width: '88%' }} /><i style={{ width: '96%' }} /><i style={{ width: '62%' }} />
    </> : ready ? <>
      {heading && <div className="b54-h"><h4>{heading}</h4></div>}
      <Content block={block} part={part} refs={refs} canvasIndex={canvasIndex} chatId={chatId} session={session}/>
      {(markdown || block.kind === 'canvas') && <BlockActions part={part} chatId={chatId} session={session}/>}
    </> : <Broken part={part} chatId={chatId} />}
  </figure>
}

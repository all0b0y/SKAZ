import { Fragment } from 'react'
import { Formula } from '../../shared/markdown'
import type { BlockProps } from './types'
import './lineChartFormula.css'

export default function FormulaBlock({block,refs}: BlockProps<'formula'>) {
  const last=block.symbols.at(-1)
  const shared=last && block.symbols.every(item=>!item.agent && item.src.length===last.src.length &&
    item.src.every((id,i)=>id===last.src[i]))
  return <div className="b54-fm">
    <div className="eq"><Formula key={block.tex} tex={block.tex} block={false}/></div>
    <dl>{block.symbols.map(item=><Fragment key={item.id}>
      <dt><Formula key={item.symbol} tex={item.symbol} block={false}/></dt>
      <dd>{item.text}{(!shared || item===last) && <> {refs(item)}</>}</dd>
    </Fragment>)}</dl>
  </div>
}

import { Fragment } from 'react'
import type { KbChartBar } from '../../types'
import { sourceTitle } from './sourceTitle'
import type { BlockProps } from './types'

const smallNumber = new Intl.NumberFormat('en', {maximumSignificantDigits: 4, useGrouping: false})

export default function Chart({ block, part, refs }: BlockProps<'chart'>) {
  // BB also sends ranked, unpaired bars. Preserve its order and only share
  // a category label for consecutive variants of the same measurement.
  const rows: Array<{ first: KbChartBar; second?: KbChartBar }> = []
  let maximum = block.unit === '%' ? 100 : 0
  for (const item of block.bars) {
    maximum = Math.max(maximum, item.value)
    const last = rows.at(-1)
    if (last && !last.second && last.first.label === item.label && last.first.alt !== item.alt) {
      last.second = item
    } else {rows.push({ first: item })}
  }

  // A shared source belongs in the legend. Otherwise keep each reference
  // with its own value so that one document never appears to support another.
  const firstBar = block.bars[0]
  const shared = firstBar && block.bars.every(item => item.agent === firstBar.agent &&
    item.src.length === firstBar.src.length && item.src.every((id, i) => id === firstBar.src[i]))
  const source = shared && firstBar.src.length === 1 ? part.sources[firstBar.src[0] ?? -1] : undefined
  const suffix = block.unit && block.unit !== '%' ? '\u00a0' + block.unit : block.unit ?? ''
  function bar(item: KbChartBar, second = false) {
    const value = (item.value > 0 && item.value < 1 ? smallNumber.format(item.value) : item.display) + suffix
    const label = item.alt && block.alt_label ? item.label + ', ' + block.alt_label : item.label
    const width = maximum ? item.value / maximum * 86 : 0
    return <div className="b54-bar" data-alt={item.alt ? '' : undefined} title={label + ': ' + value}
      style={second ? { marginTop: -7 } : undefined}>
      <i style={{ width: width + '%' }} /><span className="num">{value}</span>{!shared && refs(item)}
    </div>
  }
  return <>
    <div className="b54-bars">
      {rows.map(({ first, second }) => <Fragment key={first.id}>
        <span style={second ? { gridRow: 'span 2' } : undefined}>{first.label}</span>
        {bar(first)}{second && bar(second, true)}
      </Fragment>)}
    </div>
    {(block.alt_label || shared) && <div className="b54-leg">
      {block.alt_label && <span><i className="alt" />{block.alt_label}</span>}
      {shared && <><span className="sp" /><span>{source && sourceTitle(source)} {refs(firstBar)}</span></>}
    </div>}
  </>
}

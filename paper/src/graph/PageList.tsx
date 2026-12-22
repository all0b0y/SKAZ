import { useMemo } from 'react'
import { Icon, Side } from '../core'
import type { KbGraph } from '../types'
import { useWindowRows } from '../wiki/data'

type Props = {
  graph?: KbGraph
  query: string
  selected?: string
  search: (query: string) => void
  choose: (id: string) => void
  /** Enter in the field opens the page the search has found. */
  open: () => void
}

/** The pages on the sheet, the most linked first. The field finds one on the graph and in this list. */
export function PageList({ graph, query, selected, search, choose, open }: Props) {
  const nodes = useMemo(() => [...graph?.nodes ?? []].sort((a, b) => b.degree - a.degree || a.title.localeCompare(b.title)), [graph])
  const needle = query.trim().toLowerCase()
  const found = useMemo(() => needle ? nodes.filter(node => node.title.toLowerCase().includes(needle)) : nodes, [nodes, needle])
  const view = useWindowRows(found.length, 34)
  return <Side>
    <label className="field sd-search"><Icon name="search" />
      <input placeholder="Find a page" aria-label="Find a page" data-gq="" value={query} disabled={!nodes.length}
        onChange={event => search(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) {open()} }} />
    </label>
    {!!nodes.length && <div className="sd-group">Pages<span className="g54-side__n">links</span></div>}
    <div className="sd-list" onScroll={view.scroll}>
      <div style={{ height: view.before }} />
      {found.slice(view.first, view.last).map(node => <button type="button" className="sd-row" key={node.id} data-page={node.id}
        aria-current={node.id === selected || undefined} onClick={() => choose(node.id)}>
        <i className={node.kind === 'concept' ? 'g54-dot' : 'g54-dot m'} /><span className="t">{node.title}</span><span className="n">{node.degree}</span>
      </button>)}
      <div style={{ height: view.after }} />
      {!!needle && !found.length && <div className="sd-foot">No page has this in its title.</div>}
    </div>
  </Side>
}

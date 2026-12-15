import { useState } from 'react'
import { Aside, get, go, Icon, useData } from '../core'
import type { KbPage } from '../types'
import { pagePath } from '../wiki/data'
import type { Sim, SimNode } from './layout'

type Page = Pick<SimNode, 'node' | 'links'>
export type Selection = Page & { near: Array<Page> }
type Choose = (id: string | null) => void

// Project only the selected page and its neighbours. Coordinates stay in graphView.
export function selection(sim: Sim, id: string | null): Selection | null {
  const current = id ? sim.byId.get(id) : undefined
  if (!current) {return null}
  const near: Array<Page> = []
  for (const key of sim.adj.get(current.id) ?? []) {
    const neighbour = sim.byId.get(key)
    if (neighbour) {near.push({ node: neighbour.node, links: neighbour.links })}
  }
  near.sort((a, b) => b.links - a.links)
  return { node: current.node, links: current.links, near }
}

function Links({ pages, notes, choose }: { pages: Array<Page>; notes?: boolean; choose: Choose }) {
  const [count, show] = useState(8)
  const rows = pages.filter(page => (page.node.kind !== 'concept') === !!notes)
  if (!rows.length) {return null}
  return <>
    <h3>{notes ? 'Notes' : 'Concepts'}</h3>
    {rows.slice(0, count).map(({ node, links }) =>
      <button type="button" className="g54-ln" data-g={node.id} key={node.id} onClick={() => choose(node.id)}>
        <i className={notes ? 'm' : undefined} /><span className="t">{node.title}</span><small>{links}</small>
      </button>)}
    {rows.length > count && <button type="button" className="b54-more" onClick={() => show(count + 8)}>
      {rows.length - count} more
    </button>}
  </>
}

function summary(page: KbPage) {
  const text = page.blocks.find(block => block.text.trim())?.text ?? ''
  const clean = text.replaceAll(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, target: string, title?: string) =>
    /#\^seg-\d+$/.test(target) ? '' : title || target.split('#')[0]?.split('/').at(-1) || target).trim()
  return clean.length > 320 ? clean.slice(0, 319).trimEnd() + '…' : clean
}

export function PageCard({ libraryId, page, choose }: { libraryId: string; page: Selection; choose: Choose }) {
  const { node, links, near } = page
  const { data, error, reload } = useData('wiki:graph:page:' + libraryId + ':' + node.id, () =>
    get<KbPage>(pagePath(node.id)))
  const description = data && summary(data)
  const close = () => choose(null)
  return <Aside onClose={close}>
    <div className="as-head">
      <span className="where">{node.kind === 'concept' ? 'Concept' : 'Note'} · {links} {links === 1 ? 'link' : 'links'}</span>
      <button type="button" className="ib sm" data-tip="Close" data-tip-pos="below" aria-label="Close" onClick={close}>
        <Icon name="x" />
      </button>
    </div>
    <div className="g54-card">
      <h2>{node.title}</h2>
      {description && <p>{description}</p>}
      {error && <p role="alert">{error.message} <button type="button" className="lnk" onClick={reload}>Try again</button></p>}
      <Links pages={near} choose={choose} />
      <Links pages={near} notes choose={choose} />
    </div>
    <div className="s54-foot">
      <button type="button" className="btn fill sm" onClick={() => go('wiki', { p: node.id })}>Open page</button>
      <button type="button" className="btn ghost sm" onClick={() => go('chats', { p: node.id, title: node.title })}>Ask about this</button>
    </div>
  </Aside>
}

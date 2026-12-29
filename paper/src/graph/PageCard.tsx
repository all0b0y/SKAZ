import { Aside, get, go, Icon, useData } from '../core'
import type { KbGraph, KbGraphNode, KbPage } from '../types'
import { pagePath } from '../wiki/data'
import type { Hit } from './atlas'
import { Rows } from './Rows'

type Selection = { node: KbGraphNode; near: Array<KbGraphNode> }

export function selection(graph: KbGraph, id: string): Selection | null {
  const current = graph.nodes.find(node => node.id === id)
  if (!current) {return null}
  const neighbours = new Set<string>()
  for (const { source, target } of graph.edges) {
    if (id === source) {neighbours.add(target)}
    if (id === target) {neighbours.add(source)}
  }
  const near = graph.nodes.filter(node => neighbours.has(node.id))
  return { node: current, near: near.sort((a, b) => b.degree - a.degree) }
}

function summary(page: KbPage) {
  const text = page.blocks.find(block => block.text.trim())?.text ?? ''
  const clean = text.replaceAll(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, target: string, title?: string) =>
    /#\^seg-\d+$/.test(target) ? '' : title || target.split('#')[0]?.split('/').at(-1) || target).trim()
  return clean.length > 320 ? clean.slice(0, 319).trimEnd() + '…' : clean
}

export function PageCard({ libraryId, page, choose, showLinks }: {
  libraryId: string; page: Selection; choose: (hit: Hit | null) => void; showLinks: () => void
}) {
  const { node, near } = page
  const { data, error, reload } = useData('wiki:graph:page:' + libraryId + ':' + node.id, () =>
    get<KbPage>(pagePath(node.id)))
  const description = data && summary(data)
  const close = () => choose(null)
  const rows = (notes: boolean) => near.filter(other => (other.kind !== 'concept') === notes)
    .map(other => ({ hit: { kind: 'page' as const, id: other.id }, name: other.title, count: other.degree, note: notes }))
  return <Aside onClose={close}>
    <div className="as-head">
      <span className="where">{node.kind === 'concept' ? 'Concept' : 'Note'} · {node.degree} {node.degree === 1 ? 'link' : 'links'}</span>
      <button type="button" className="ib sm" data-tip="Close" data-tip-pos="below" aria-label="Close" onClick={close}>
        <Icon name="x" />
      </button>
    </div>
    <div className="g54-card">
      <h2>{node.title}</h2>
      {description && <p>{description}</p>}
      {error && <p role="alert">{error.message} <button type="button" className="lnk" onClick={reload}>Try again</button></p>}
      <Rows title="Concepts" rows={rows(false)} choose={choose} />
      <Rows title="Notes" rows={rows(true)} choose={choose} />
    </div>
    <div className="s54-foot">
      <button type="button" className="btn fill sm" onClick={showLinks}>Show links</button>
      <button type="button" className="btn ghost sm" onClick={() => go('wiki', { p: node.id })}>Open page</button>
      <button type="button" className="btn ghost sm" onClick={() => go('chats', { p: node.id, title: node.title })}>Ask about this</button>
    </div>
  </Aside>
}

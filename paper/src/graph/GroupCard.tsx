import { Aside, Icon } from '../core'
import { plural } from '../reference/core'
import type { Atlas, Hit } from './atlas'
import { Rows } from './Rows'
import type { Row } from './Rows'

interface Props {
  atlas: Atlas
  hit: Hit
  choose: (hit: Hit | null) => void
  zoom: () => void
  pick: (pages: Array<string>) => void
  openFolder: (id: string) => void
}
/** More pages than this are looked through in the list on the left. */
const MAIN = 24

/** What a folder, a theme or a material holds and what it is linked to. */
export function GroupCard({ atlas, hit, choose, zoom, pick, openFolder }: Props) {
  const areas = new Map(atlas.areas.map(item => [item.id, item]))
  const groups = new Map(atlas.areas.flatMap(item => item.groups.map(group => [group.id, group] as const)))
  const area = hit.kind === 'area' ? areas.get(hit.id) : undefined, group = hit.kind === 'group' ? groups.get(hit.id) : undefined
  const thing = area ?? group, folder = atlas.whole ? area ?? areas.get(group?.area ?? '') : undefined
  if (!thing) {return null}

  const inside = new Set(thing.pages)
  const main = atlas.graph.nodes.filter(node => inside.has(node.id)).sort((a, b) => b.degree - a.degree).slice(0, MAIN)
    .map((node): Row => ({ hit: { kind: 'page', id: node.id }, name: node.title, count: node.degree, note: node.kind !== 'concept' }))
  const linked = area
    ? atlas.ties.flatMap(({ a, b, count }): Array<Row> => {
      const other = a === area.id ? areas.get(b) : b === area.id ? areas.get(a) : undefined
      return other ? [{ hit: { kind: 'area', id: other.id }, name: other.name, count }] : []
    })
    : [...atlas.near.get(thing.id) ?? []].sort((a, b) => b[1] - a[1]).flatMap(([id, count]): Array<Row> => {
      const other = groups.get(id), from = other && other.area !== group?.area ? areas.get(other.area)?.name : undefined
      return other ? [{ hit: { kind: 'group', id }, name: from ? other.name + ' · ' + from : other.name, count }] : []
    })
  const kind = atlas.kind === 'theme' ? 'Theme' : 'Material', close = () => choose(null)
  return <Aside onClose={close}>
    <div className="as-head">
      <span className="where">{[area ? 'Folder' : kind, ...area || !folder ? [] : [folder.name], plural(thing.pages.length, 'page', 'pages')].join(' · ')}</span>
      <button type="button" className="ib sm" data-tip="Close" data-tip-pos="below" aria-label="Close" onClick={close}><Icon name="x" /></button>
    </div>
    <div className="g54-card">
      <h2>{thing.name}</h2>
      <Rows title="Linked to" rows={linked} choose={choose} />
      {area && <Rows title={kind + 's'} choose={choose}
        rows={area.groups.map(({ id, name, pages }) => ({ hit: { kind: 'group', id }, name, count: pages.length }))} />}
      <Rows title="Main pages" rows={main} choose={choose} />
    </div>
    <div className="s54-foot">
      <button type="button" className="btn fill sm" onClick={zoom}>Zoom in</button>
      <button type="button" className="btn ghost sm" onClick={() => pick(thing.pages)}>Select pages</button>
      {folder?.id && <button type="button" className="btn ghost sm" onClick={() => openFolder(folder.id)}>Open folder</button>}
    </div>
  </Aside>
}

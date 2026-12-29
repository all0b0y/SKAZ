import type { SheetGraph, SheetNode } from './data'
import { sceneOf } from './scene'
import type { Between, Bundle } from './scene'

/** The whole library by folders, or one folder by themes or by materials. */
export type By = 'folder' | 'theme' | 'material'
/** Pages of one theme, or of one material, inside one folder. */
export interface Group { id: string; name: string; area: string; pages: Array<string> }
/** A folder. `pages` counts those it shares with another folder; its groups do not. */
export interface Area { id: string; name: string; pages: Array<string>; groups: Array<Group> }
export interface Hit { kind: 'page' | 'group' | 'area'; id: string }
export interface Atlas {
  graph: SheetGraph
  /** Folders are drawn. Otherwise the sheet is the inside of one folder. */
  whole: boolean
  kind: 'theme' | 'material'
  areas: Array<Area>
  between: Array<Between>
  /** Connections between folders, the strongest first. */
  ties: Array<Bundle>
  /** For each group, how many lines lead to each other group. */
  near: Map<string, Map<string, number>>
  /** The group of a page. A page of two folders has none. */
  home: Map<string, string>
}

export const sameHit = (a: Hit | null, b: Hit | null) => a?.kind === b?.kind && a?.id === b?.id

/** The first of those that occur most often. */
function most(ids: Array<string>) {
  const counts = new Map<string, number>()
  for (const id of ids) {counts.set(id, (counts.get(id) ?? 0) + 1)}
  return [...counts].reduce<[string, number]>((a, b) => b[1] > a[1] ? b : a, ['', 0])[0]
}

/** The theme or the material a page is shown under, and its name. */
export function grouping(graph: SheetGraph, by: By) {
  const kind = by === 'material' || !graph.topics.length ? 'material' as const : 'theme' as const
  const theme = new Map(graph.materials.map(item => [item.id, item.topic]))
  const names = new Map((kind === 'theme' ? graph.topics : graph.materials).map(item => [item.id, item.name]))
  return {
    kind,
    of: (node: SheetNode) => kind === 'material' ? node.material_ids[0] ?? '' : most(node.material_ids.flatMap(id => theme.get(id) ?? [])),
    name: (id: string) => names.get(id) ?? 'No ' + kind,
  }
}

export function atlasOf(graph: SheetGraph, by: By): Atlas {
  const whole = by === 'folder', { kind, of, name } = grouping(graph, by)
  const { islands, between, bundles } = whole ? sceneOf(graph)
    : { islands: graph.nodes.length ? [{ id: '*', name: '', pages: graph.nodes.map(node => node.id) }] : [], between: [], bundles: [] }
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  const shared = new Map<string, Array<string>>()
  for (const { page, islands: folders } of between) {
    for (const id of folders) {shared.set(id, [...shared.get(id) ?? [], page])}
  }
  const areas = islands.map((island): Area => {
    const groups = new Map<string, Group & { key: string }>()
    for (const page of island.pages) {
      const node = nodes.get(page)
      if (!node) {continue}
      const key = of(node), group = groups.get(key)
      if (group) {group.pages.push(page)} else {groups.set(key, { key, id: island.id + '/' + key, name: name(key), area: island.id, pages: [page] })}
    }
    return { id: island.id, name: island.name, pages: [...island.pages, ...shared.get(island.id) ?? []],
      groups: [...groups.values()].sort((a, b) => b.pages.length - a.pages.length || Number(!a.key) - Number(!b.key) || a.name.localeCompare(b.name))
        .map(({ id, name: title, area, pages }) => ({ id, name: title, area, pages })) }
  })
  const home = new Map(areas.flatMap(area => area.groups.flatMap(group => group.pages.map(page => [page, group.id] as const))))
  const near = new Map<string, Map<string, number>>()
  const count = (a: string, b: string) => {
    const row = near.get(a) ?? new Map<string, number>()
    near.set(a, row.set(b, (row.get(b) ?? 0) + 1))
  }
  for (const { source, target } of graph.edges) {
    const a = home.get(source), b = home.get(target)
    if (a !== undefined && b !== undefined && a !== b) {count(a, b); count(b, a)}
  }
  return { graph, whole, kind, areas, between, ties: bundles, near, home }
}

export function pagesOf(atlas: Atlas, { kind, id }: Hit): Array<string> {
  if (kind === 'page') {return [id]}
  if (kind === 'area') {return atlas.areas.find(area => area.id === id)?.pages ?? []}
  return atlas.areas.flatMap(area => area.groups).find(group => group.id === id)?.pages ?? []
}

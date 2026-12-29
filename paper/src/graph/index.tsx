import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { addMaterial, get, Icon, useData, useLook, useRoute } from '../core'
import { AnimalLoader } from '../shared/AnimalLoader'
import type { KbLibrary } from '../types'
import { Around } from './Around'
import { atlasOf } from './atlas'
import type { By, Hit } from './atlas'
import { cachedGraph, loadGraph } from './data'
import type { Named, SheetGraph } from './data'
import { FolderPicker } from './FolderPicker'
import { GroupCard } from './GroupCard'
import { readInk } from './ink'
import type { View } from './layout'
import { LinePicker } from './LinePicker'
import { mapView } from './mapView'
import { PageCard, selection } from './PageCard'
import { PageList } from './PageList'
import { Picked } from './Picked'
import { loadPlaces, savePlaces } from './places'
import type { Places } from './places'
import { DEFAULT_LINES, visible } from './scene'
import { Figure, Strip } from '../shell/Strip'
import './graph.css'

function EmptyGraph() {
  return <div className="g54-empty"><div>
    <h4>Nothing to connect yet</h4>
    <p>The graph draws itself from your wiki. Add a few materials and SKAZ will link the concepts they share.</p>
    <button type="button" className="btn fill sm" onClick={() => addMaterial()}>Add materials</button>
  </div></div>
}

const arrows = new Map<string, readonly [dx: number, dy: number]>([['ArrowLeft', [-1, 0]], ['ArrowRight', [1, 0]], ['ArrowUp', [0, -1]], ['ArrowDown', [0, 1]]])
const nothing: ReadonlySet<string> = new Set()
type Scope = { libraryId: string; initialPage?: string; indexing: boolean }

function GraphScreen({ libraryId, initialPage, indexing }: Scope) {
  const { theme, accent, base, glass, motion } = useLook()
  const [folder, setFolder] = useState<Named>()
  const folderId = folder?.id
  const [themeGroups, setThemeGroups] = useState(true)
  const by: By = folder ? themeGroups ? 'theme' : 'material' : 'folder'
  const [lines, setLines] = useState(DEFAULT_LINES)
  const [concepts, setConcepts] = useState(false)
  const [query, setQuery] = useState('')
  const [selected, choose] = useState<Hit | null>(initialPage ? { kind: 'page', id: initialPage } : null)
  /** Pages the reader came through. While it is here, the links of the chosen page are shown instead of the map. */
  const [way, setWay] = useState<Array<string>>()
  const [picked, setPicked] = useState(nothing)
  const [framing, setFraming] = useState(false)
  const [graph, setGraph] = useState<SheetGraph | undefined>(() => cachedGraph(libraryId))
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const canvas = useRef<HTMLCanvasElement>(null)
  const small = useRef<HTMLDivElement>(null)
  const frame = useRef(false)
  const view = useRef<ReturnType<typeof mapView>>()
  const palette = useRef<ReturnType<typeof readInk>>()
  const places = useRef<Places>()
  const kept = useRef<{ folderId?: string; by: By; view: View }>()
  const [loaded, setLoaded] = useState<{ folderId?: string; by: By }>()
  const ready = loaded?.by === by && loaded.folderId === folderId

  // The Undo action in a chat toast survives navigation to this screen.
  useEffect(() => {
    const changed = () => retry(n => n + 1)
    window.addEventListener('paper:wiki-changed', changed)
    return () => window.removeEventListener('paper:wiki-changed', changed)
  }, [])

  useEffect(() => {
    let live = true
    void loadPlaces(libraryId, folderId, by).then(saved => {
      if (!live) {return}
      places.current = saved
      setLoaded({ folderId, by })
    })
    return () => {live = false}
  }, [libraryId, folderId, by])

  // Revalidate on each opening, independently of local grouping and line filters.
  useEffect(() => {
    let live = true
    void loadGraph(libraryId, folderId).then(data => {
      if (!live) {return}
      setGraph(data)
      setError('')
    }, (error_: unknown) => {
      if (live) {
        setGraph(undefined)
        setError(error_ instanceof Error ? error_.message : 'Couldn’t load the graph.')
      }
    })
    return () => { live = false }
  }, [libraryId, folderId, indexing, attempt])

  const data = useMemo(() => {
    if (!graph) {return}
    const nodes = concepts ? graph.nodes.filter(node => node.kind === 'concept') : graph.nodes
    return visible({ ...graph, nodes }, lines)
  }, [graph, concepts, lines])
  const empty = !folder && data && data.nodes.length < 3
  const atlas = useMemo(() => data && atlasOf(data, by), [data, by])
  const page = useMemo(() => data && selected?.kind === 'page' ? selection(data, selected.id) : null, [data, selected])
  const shown = selected?.kind === 'page' && !page ? null : selected
  const trail = page ? way : undefined, onMap = !trail
  const ranked = useMemo(() => [...data?.nodes ?? []].sort((a, b) => b.degree - a.degree), [data])
  // Pages that are deleted or hidden by the filter do not count.
  const chosen = useMemo(() => {
    const pages = new Map(data?.nodes.map(node => [node.id, node]))
    return [...picked].flatMap(id => pages.get(id) ?? [])
  }, [data, picked])

  const select = (hit: Hit | null) => {
    if (!hit) {setQuery('')}
    setWay(undefined)
    choose(hit)
  }
  const setFrame = (on: boolean) => {
    frame.current = on
    setFraming(on)
  }
  /** Pages that are all selected already are let go. Otherwise the missing ones are added. */
  const pick = (ids: Array<string>) => {
    setFrame(false)
    setPicked(old => {
      const next = new Set(old), known = ids.every(id => old.has(id))
      for (const id of ids) {if (known) {next.delete(id)} else {next.add(id)}}
      return next
    })
  }
  /** Puts a page in the middle of its links. A page already passed takes the reader back to it. */
  const showLinks = (id: string) => {
    const from = trail && page?.node.id, passed = trail ?? [], at = passed.indexOf(id)
    setWay(at >= 0 ? passed.slice(0, at) : from && from !== id ? [...passed, from] : passed)
    choose({ kind: 'page', id })
  }
  const latest = useRef({ pick, showLinks })
  useLayoutEffect(() => {latest.current = { pick, showLinks }})

  const filter = useCallback((next: boolean, target?: Named) => {
    choose(null)
    setWay(undefined)
    setQuery('')
    setConcepts(next)
    if (folderId !== target?.id) {
      setError('')
      setGraph(cachedGraph(libraryId, target?.id))
      setFolder(target)
      setThemeGroups(true)
      setPicked(nothing)
    }
  }, [folderId, libraryId])
  useLayoutEffect(() => {
    palette.current = undefined
    view.current?.repaint()
  }, [theme, accent, base, glass])

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element || !atlas?.graph.nodes.length || empty || !ready || !onMap) {return}
    const last = kept.current
    const current = mapView(element, atlas, {
      ink: () => palette.current ??= readInk(element),
      reduced: motion !== 'full',
      places: places.current,
      view: last?.by === by && last.folderId === folderId ? last.view : undefined,
      small: small.current ?? undefined,
      framing: () => frame.current,
      onSelect: choose,
      onOpen: id => latest.current.showLinks(id),
      onPick: ids => latest.current.pick(ids),
      onRest: settled => {
        // A Concepts layout must not evict the saved positions of notes.
        if (concepts && places.current) {
          const merged = new Map(places.current)
          for (const [id, point] of settled) {merged.set(id, point)}
          places.current = merged
        } else {places.current = settled}
        void savePlaces(libraryId, folderId, places.current, by)
      },
    })
    view.current = current
    return () => {
      kept.current = current.moved ? { folderId, by, view: current.camera } : undefined
      current.dispose()
      view.current = undefined
    }
  }, [atlas, empty, concepts, motion, libraryId, folderId, by, ready, onMap])

  useLayoutEffect(() => {view.current?.pick(new Set(chosen.map(node => node.id)))}, [chosen, atlas, motion, ready, onMap])
  useLayoutEffect(() => {view.current?.select(shown)}, [shown, atlas, motion, ready, onMap])

  function search(value: string) {
    setQuery(value)
    const needle = value.trim().toLowerCase()
    const found = needle ? ranked.find(node => node.title.toLowerCase().includes(needle)) : undefined
    if (found || onMap) {choose(found ? { kind: 'page', id: found.id } : null)}
  }
  function keyboard(event: KeyboardEvent<HTMLCanvasElement>) {
    const current = view.current
    if (!current || event.defaultPrevented || event.nativeEvent.isComposing) {return}
    const { key } = event, step = arrows.get(key)
    if (step) {choose(current.toward(shown, ...step))}
    else if (key === 'Enter' && shown) {current.open(shown)}
    else if (key === 'Escape') {
      if (framing) {setFrame(false)}
      else if (shown) {select(null)}
      else if (chosen.length) {setPicked(nothing)}
      else {current.fit()}
    }
    else if (key === '+' || key === '=') {current.zoom(1.25)}
    else if (key === '-' || key === '−') {current.zoom(0.8)}
    else if (key === '0') {current.fit()}
    else {return}
    event.preventDefault()
  }
  function groupBy(themes: boolean) {
    if (selected?.kind !== 'page') {choose(null)}
    setThemeGroups(themes)
  }
  return <div className="g54" data-picked={!!chosen.length}>
    <Strip section="graph" now={<FolderPicker libraryId={libraryId} folder={folder} choose={target => filter(concepts, target)} />}
      up={() => filter(false)} meta={data && !empty && <><Figure value={data.nodes.length} one="page" /><Figure value={data.edges.length} one="link" /></>}>
      <span className="seg" role="group" aria-label="Show">
        <button type="button" aria-pressed={!concepts} data-gf="all" onClick={() => filter(false, folder)}>All</button>
        <button type="button" aria-pressed={concepts} data-gf="c" onClick={() => filter(true, folder)}>Concepts</button>
      </span>
    </Strip>
    <PageList graph={empty ? undefined : data} query={query} selected={page?.node.id} search={search}
      choose={id => {if (onMap) {select({ kind: 'page', id })} else {showLinks(id)}}} open={() => {if (page) {showLinks(page.node.id)}}} />
    {error && !graph ? <div className="empty" role="alert">
      <p>{error}</p><button type="button" className="btn sm" onClick={() => retry(attempt + 1)}>Try again</button>
    </div> : !data ? <AnimalLoader size="page" label="Loading graph…"/>
      : empty ? <EmptyGraph />
      : !data.nodes.length ? <div className="empty" role="status">Nothing to connect yet</div>
      : atlas && trail && page ? <Around key={page.node.id} atlas={atlas} id={page.node.id} trail={trail} picked={picked} go={showLinks} pick={pick} map={() => setWay(undefined)} />
      : <div className="g54-c" data-framing={framing}>
        <canvas ref={canvas} tabIndex={0} onKeyDown={keyboard}
          aria-label={'Graph of ' + data.nodes.length + ' pages and ' + data.edges.length + ' links. Arrow keys choose a page, Enter shows its links.'} />
        <div className="g54-top">
          {folder && !!data.topics.length && <span className="seg" role="group" aria-label="Group by">
            <button type="button" aria-pressed={themeGroups} onClick={() => groupBy(true)}>By theme</button>
            <button type="button" aria-pressed={!themeGroups} onClick={() => groupBy(false)}>By material</button>
          </span>}
          <LinePicker lines={lines} change={setLines} />
          <button type="button" className="btn sm" aria-pressed={framing} data-tip="Drag a frame around pages, or hold Shift" data-tip-pos="below"
            onClick={() => {setFrame(!framing); canvas.current?.focus()}}><Icon name="scan-text" />Select</button>
        </div>
        <div className="g54-leg"><span><i />Concept</span><span><i className="m" />Note</span>
          {!!atlas?.between.length && <span><i className="s" />In two folders</span>}
        </div>
        <div className="g54-corner">
          <div className="g54-small" ref={small} aria-hidden="true" />
          <div className="g54-z">
            <button type="button" className="ib sm" aria-label="Zoom out" data-tip="Zoom out" data-tip-pos="below" onClick={() => view.current?.zoom(0.8)}><Icon name="minus" /></button>
            <button type="button" className="ib sm" aria-label="Zoom in" data-tip="Zoom in" data-tip-pos="below" onClick={() => view.current?.zoom(1.25)}><Icon name="plus" /></button>
            <button type="button" className="ib sm" aria-label="Fit" data-tip="Fit" data-tip-pos="below" onClick={() => view.current?.fit()}><Icon name="maximize-2" /></button>
          </div>
        </div>
      </div>}
    <Picked pages={chosen} clear={() => setPicked(nothing)} gone={ids => setPicked(old => new Set([...old].filter(id => !ids.includes(id))))} />
    {onMap && page && !empty && <PageCard key={page.node.id} libraryId={libraryId} page={page} choose={select} showLinks={() => showLinks(page.node.id)} />}
    {onMap && atlas && !empty && shown && shown.kind !== 'page' && <GroupCard key={shown.id} atlas={atlas} hit={shown} choose={select} pick={pick}
      zoom={() => view.current?.approach(shown)} openFolder={id => {
        const target = atlas.graph.folders.find(item => item.id === id)
        if (target) {filter(concepts, target)}
      }} />}
  </div>
}

export default function Graph() {
  const { p } = useRoute()
  const { data: library, error, reload } = useData('library', () => get<KbLibrary>('/kb/library'))
  if (!library?.library_id) {
    return error ? <div className="empty" role="alert">
      <p>{error.message}</p><button type="button" className="btn sm" onClick={reload}>Try again</button>
    </div> : <AnimalLoader size="page" label="Loading graph…"/>
  }
  return <GraphScreen key={library.library_id + ':' + (p.p ?? '')} libraryId={library.library_id}
    indexing={!!library.indexing} initialPage={p.p} />
}

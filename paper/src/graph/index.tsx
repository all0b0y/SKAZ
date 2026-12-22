import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { addMaterial, get, go, Icon, useData, useLook, useRoute } from '../core'
import { AnimalLoader } from '../shared/AnimalLoader'
import type { KbFolder, KbGraph, KbLibrary } from '../types'
import { cachedGraph, loadGraph } from './data'
import { FolderPicker } from './FolderPicker'
import { PageList } from './PageList'
import { graphView } from './graphView'
import type { Places } from './graphView'
import { readInk } from './ink'
import { PageCard, selection } from './PageCard'
import type { Selection } from './PageCard'
import { loadPlaces, savePlaces } from './places'
import { Figure, Strip } from '../shell/Strip'
import './graph.css'

function onlyConcepts(graph: KbGraph): KbGraph {
  const nodes = graph.nodes.filter(node => node.kind === 'concept')
  const keep = new Set(nodes.map(node => node.id))
  return { nodes, edges: graph.edges.filter(edge => keep.has(edge.source) && keep.has(edge.target)) }
}

function EmptyGraph() {
  return <div className="g54-empty"><div>
    <h4>Nothing to connect yet</h4>
    <p>The graph draws itself from your wiki. Add a few materials and SKAZ will link the concepts they share.</p>
    <button type="button" className="btn fill sm" onClick={() => addMaterial()}>Add materials</button>
  </div></div>
}

const openPage = (id: string) => go('wiki', { p: id })
type Scope = { libraryId: string; initialPage?: string; indexing: boolean }

function GraphScreen({ libraryId, initialPage, indexing }: Scope) {
  const { theme, accent, base, glass, motion } = useLook()
  const [folder, setFolder] = useState<KbFolder>()
  const folderId = folder?.id
  const [concepts, setConcepts] = useState(false)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<Selection | null>(null)
  const [graph, setGraph] = useState<KbGraph>()
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const canvas = useRef<HTMLCanvasElement>(null)
  const view = useRef<ReturnType<typeof graphView>>()
  const palette = useRef<ReturnType<typeof readInk>>()
  const places = useRef<Places>()
  const selected = useRef(initialPage ?? null)

  // The Undo action in a chat toast survives navigation to this screen.
  useEffect(() => {
    const changed = () => retry(n => n + 1)
    window.addEventListener('paper:wiki-changed', changed)
    return () => window.removeEventListener('paper:wiki-changed', changed)
  }, [])

  // Revalidate the transport's ETag on each opening, including a warm layout.
  useEffect(() => {
    let live = true
    // A busy index can hold the validator for seconds. If this session has
    // already drawn this folder, show it while the server checks its ETag.
    const positions = loadPlaces(libraryId, folderId).then(saved => {
      if (!live) {return}
      places.current = saved
      const preview = cachedGraph(libraryId, folderId)
      if (preview && saved.size) {setGraph(previous => previous ?? preview)}
    })
    void Promise.all([loadGraph(libraryId, folderId), positions]).then(([data]) => {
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

  const choose = useCallback((key: string | null) => {
    const current = view.current
    if (!current) {return}
    const next = selection(current.sim, key)
    selected.current = next?.node.id ?? null
    current.select(selected.current)
    setPage(next)
  }, [])

  const empty = !folder && graph && graph.nodes.length < 3
  const data = useMemo(() => graph && concepts ? onlyConcepts(graph) : graph, [graph, concepts])
  useLayoutEffect(() => {
    palette.current = undefined
    view.current?.repaint()
  }, [theme, accent, base, glass])

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element || !data?.nodes.length || empty) {return}
    const current = graphView(element, data, {
      ink: () => palette.current ??= readInk(element),
      reduced: motion !== 'full',
      places: places.current,
      onSelect: choose,
      onOpen: openPage,
      onRest: settled => {
        // A Concepts layout must not evict the saved positions of notes.
        if (concepts && places.current) {
          const merged = new Map(places.current)
          for (const [id, point] of settled) {merged.set(id, point)}
          places.current = merged
        } else {places.current = settled}
        void savePlaces(libraryId, folderId, places.current)
      },
    })
    view.current = current
    const initial = selected.current ? requestAnimationFrame(() => choose(selected.current)) : 0
    return () => {
      cancelAnimationFrame(initial)
      current.dispose()
      view.current = undefined
    }
  }, [data, empty, concepts, motion, libraryId, folderId, choose])

  function filter(next: boolean, target?: KbFolder) {
    choose(null)
    selected.current = null
    setQuery('')
    setConcepts(next)
    if (folderId !== target?.id) {
      setError('')
      setGraph(undefined)
      setFolder(target)
    }
  }
  function search(value: string) {
    setQuery(value)
    const needle = value.trim().toLowerCase()
    choose(needle ? view.current?.sim.order.find(n => n.node.title.toLowerCase().includes(needle))?.id ?? null : null)
  }
  function keyboard(event: KeyboardEvent<HTMLCanvasElement>) {
    const current = view.current
    if (!current || event.defaultPrevented || event.nativeEvent.isComposing) {return}
    const { key } = event
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) {
      const { order } = current.sim
      const index = order.findIndex(n => n.id === selected.current)
      const forward = key === 'ArrowRight' || key === 'ArrowDown'
      const next = forward ? index + 1 : index < 1 ? order.length - 1 : index - 1
      choose(order[next % order.length]?.id ?? null)
    } else if (key === 'Enter' && selected.current) {openPage(selected.current)}
    else if (key === '+' || key === '=') {current.zoom(1.25)}
    else if (key === '-' || key === '−') {current.zoom(0.8)}
    else if (key === '0') {current.fit()}
    else {return}
    event.preventDefault()
  }
  return <div className="g54">
    <Strip section="graph" now={<FolderPicker libraryId={libraryId} folder={folder} choose={target => filter(concepts, target)} />}
      up={() => filter(false)} meta={data && !empty && <><Figure value={data.nodes.length} one="page" /><Figure value={data.edges.length} one="link" /></>}>
      <span className="seg" role="group" aria-label="Show">
        <button type="button" aria-pressed={!concepts} data-gf="all" onClick={() => filter(false, folder)}>All</button>
        <button type="button" aria-pressed={concepts} data-gf="c" onClick={() => filter(true, folder)}>Concepts</button>
      </span>
    </Strip>
    <PageList graph={empty ? undefined : data} query={query} selected={page?.node.id} search={search}
      choose={choose} open={() => { if (page) {openPage(page.node.id)} }} />
    {error && !graph ? <div className="empty" role="alert">
      <p>{error}</p><button type="button" className="btn sm" onClick={() => retry(attempt + 1)}>Try again</button>
    </div> : !data ? <AnimalLoader size="page" label="Loading graph…"/>
      : empty ? <EmptyGraph />
      : !data.nodes.length ? <div className="empty" role="status">Nothing to connect yet</div>
      : <div className="g54-c">
        <canvas ref={canvas} tabIndex={0} onKeyDown={keyboard}
          aria-label={'Graph of ' + data.nodes.length + ' pages and ' + data.edges.length + ' links. Arrow keys choose a page, Enter opens it.'} />
        <div className="g54-leg"><span><i />Concept</span><span><i className="m" />Note</span></div>
        <div className="g54-z">
          <button type="button" className="ib sm" aria-label="Zoom out" data-tip="Zoom out" data-tip-pos="below" onClick={() => view.current?.zoom(0.8)}><Icon name="minus" /></button>
          <button type="button" className="ib sm" aria-label="Zoom in" data-tip="Zoom in" data-tip-pos="below" onClick={() => view.current?.zoom(1.25)}><Icon name="plus" /></button>
          <button type="button" className="ib sm" aria-label="Fit" data-tip="Fit" data-tip-pos="below" onClick={() => view.current?.fit()}><Icon name="maximize-2" /></button>
        </div>
      </div>}
    {page && !empty && !!data?.nodes.length && <PageCard key={page.node.id} libraryId={libraryId} page={page} choose={id => {
      if (!id) {setQuery('')}
      choose(id)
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

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { addMaterial, get, go, Icon, Popover, useData, useLook, useRoute } from '../core'
import { Switch } from '../settings/controls'
import { AnimalLoader } from '../shared/AnimalLoader'
import type { KbLibrary } from '../types'
import { cachedGraph, loadGraph } from './data'
import type { Named, SheetGraph } from './data'
import { FolderPicker } from './FolderPicker'
import { PageList } from './PageList'
import { islandView } from './islandView'
import { readInk } from './ink'
import type { View } from './layout'
import { PageCard, selection } from './PageCard'
import { loadPlaces, savePlaces } from './places'
import type { Places } from './places'
import { DEFAULT_LINES, sceneOf, visible } from './scene'
import type { By, Lines } from './scene'
import { Figure, Strip } from '../shell/Strip'
import './graph.css'

const switches = [['connection', 'Connections'], ['text', 'Links in the text'], ['auto', 'Automatic lists']] as const

function LinePicker({ lines, change }: { lines: Lines; change: (lines: Lines) => void }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  return <>
    <button type="button" className="btn sm" aria-haspopup="dialog" aria-expanded={!!anchor}
      onClick={event => setAnchor(anchor ? null : event.currentTarget)}>Lines<Icon name="chevron-down" /></button>
    {anchor && <Popover anchor={anchor} label="Lines on the graph" onClose={() => setAnchor(null)} className="g54-lines">
      <div className="pop__sec">Lines on the graph</div>
      {switches.map(([kind, label]) => <label key={kind}>{label}
        <Switch label={label} value={lines[kind]} onChange={value => change({ ...lines, [kind]: value })} />
      </label>)}
    </Popover>}
  </>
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
  const [folder, setFolder] = useState<Named>()
  const folderId = folder?.id
  const [themeGroups, setThemeGroups] = useState(false)
  const by: By = folder ? themeGroups ? 'theme' : 'material' : 'folder'
  const [lines, setLines] = useState(DEFAULT_LINES)
  const [concepts, setConcepts] = useState(false)
  const [query, setQuery] = useState('')
  const [selected, choose] = useState<string | null>(initialPage ?? null)
  const [graph, setGraph] = useState<SheetGraph | undefined>(() => cachedGraph(libraryId))
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const canvas = useRef<HTMLCanvasElement>(null)
  const view = useRef<ReturnType<typeof islandView>>()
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
  const scene = useMemo(() => data && sceneOf(data, by), [data, by])
  const page = useMemo(() => data && selected ? selection(data, selected) : null, [data, selected])
  const titles = useMemo(() => new Map(data?.nodes.map(node => [node.id, node.title.toLowerCase()])), [data])

  const filter = useCallback((next: boolean, target?: Named) => {
    choose(null)
    setQuery('')
    setConcepts(next)
    if (folderId !== target?.id) {
      setError('')
      setGraph(cachedGraph(libraryId, target?.id))
      setFolder(target)
      setThemeGroups(false)
    }
  }, [folderId, libraryId])
  useLayoutEffect(() => {
    palette.current = undefined
    view.current?.repaint()
  }, [theme, accent, base, glass])

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element || !scene?.graph.nodes.length || empty || !ready) {return}
    const last = kept.current
    const current = islandView(element, scene, {
      ink: () => palette.current ??= readInk(element),
      reduced: motion !== 'full',
      places: places.current,
      view: last?.by === by && last.folderId === folderId ? last.view : undefined,
      onSelect: choose,
      onOpen: openPage,
      onIsland: id => {
        if (!id || folderId) {return}
        const target = scene.graph.folders.find(item => item.id === id)
        if (target) {filter(concepts, target)}
      },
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
  }, [scene, empty, concepts, motion, libraryId, folderId, filter, by, ready])

  useLayoutEffect(() => {view.current?.select(page?.node.id ?? null)}, [page, scene, motion, ready])

  function search(value: string) {
    setQuery(value)
    const needle = value.trim().toLowerCase()
    choose(needle ? view.current?.order.find(id => titles.get(id)?.includes(needle)) ?? null : null)
  }
  function keyboard(event: KeyboardEvent<HTMLCanvasElement>) {
    const current = view.current
    if (!current || event.defaultPrevented || event.nativeEvent.isComposing) {return}
    const { key } = event
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) {
      const { order } = current
      const index = order.indexOf(page?.node.id ?? '')
      const forward = key === 'ArrowRight' || key === 'ArrowDown'
      const next = forward ? index + 1 : index < 1 ? order.length - 1 : index - 1
      choose(order[next % order.length] ?? null)
    } else if (key === 'Enter' && page) {openPage(page.node.id)}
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
        <div className="g54-top">
          {folder && <span className="seg" role="group" aria-label="Group by">
            <button type="button" aria-pressed={!themeGroups} onClick={() => setThemeGroups(false)}>By material</button>
            <button type="button" aria-pressed={themeGroups} onClick={() => setThemeGroups(true)}>By theme</button>
          </span>}
          <LinePicker lines={lines} change={setLines} />
        </div>
        <div className="g54-leg"><span><i />Concept</span><span><i className="m" />Note</span>
          {!!scene?.between.length && <span><i className="s" />{by === 'folder' ? 'In two folders' :
            by === 'material' ? 'In two materials' : 'In two themes'}</span>}
        </div>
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

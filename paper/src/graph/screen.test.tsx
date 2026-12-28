import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { get, go } from '../core'
import { api } from '../shared/network'
import type { IslandOptions } from './islandView'
import Graph from './index'
import { loadPlaces, savePlaces } from './places'
import type { Scene } from './scene'
import { must } from './testScenes'

vi.hoisted(() => { Object.assign(window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), skazPaper: {}, skaz: {} }) })
vi.mock('../core', async () => ({ ...await vi.importActual<object>('../core'), Icon: () => null, get: vi.fn(), go: vi.fn() }))
vi.mock('../shared/network', async () => ({ ...await vi.importActual<object>('../shared/network'), api: { request: vi.fn() } }))
vi.mock('../shared/AnimalLoader', () => ({ AnimalLoader: () => null }))
vi.mock('./places', () => ({ loadPlaces: vi.fn(), savePlaces: vi.fn() }))
/** The sheet is tested on its own. Here: what the screen gives to it and what it does with the answers. */
interface Sheet { scene: Scene; options: IslandOptions; select: ReturnType<typeof vi.fn>; closed: boolean; moved: boolean }
const sheets = vi.hoisted(() => [] as Array<Sheet>)
vi.mock('./islandView', () => ({
  FAR: 0.56,
  islandView: (_canvas: HTMLCanvasElement, scene: Scene, options: IslandOptions) => {
    const sheet: Sheet = { scene, options, select: vi.fn(), closed: false, moved: false }
    sheets.push(sheet)
    return { camera: { x: 7, y: 8, k: 2 }, get moved() { return sheet.moved }, order: [...scene.graph.nodes].sort((a, b) => b.degree - a.degree).map(node => node.id),
      select: sheet.select, zoom: vi.fn(), fit: vi.fn(), repaint: vi.fn(), dispose: () => { sheet.closed = true } }
  },
}))

const folder = (id: string, name: string) => ({ id, name, material_count: 2, system: false, created_at: '2026-01-01' })
const whole = {
  ids: ['a', 'b', 'c', 'd', 'n', 'both', 'home'], titles: ['Carbon price', 'Risk', 'Street width', 'Shade', 'My note', 'Heat', 'Climate'],
  kinds: ['concept', 'concept', 'concept', 'concept', 'note', 'concept', 'folder'], folders: [['f1'], ['f1'], ['f2'], ['f2'], [], ['f1', 'f2'], ['f1']],
  hubs: [false, false, false, false, false, false, false],
  edges: [[0, 1], [0, 2], [1, 2], [2, 3], [4, 0], [0, 5], [6, 0], [0, 6]], lines: 'tcctaaat',
  sources: [[0], [1], [2], [2], [], [0, 2], [0]],
  materials: [{ id: 'm1', title: 'Lecture', topic: 0 }, { id: 'm2', title: 'Report', topic: null }, { id: 'm3', title: 'Atlas', topic: 1 }],
  topics: [{ id: 't1', name: 'Prices' }, { id: 't2', name: 'Streets' }], folder_names: [{ id: 'f1', name: 'Climate' }, { id: 'f2', name: 'Cities' }],
}
const inside = {
  ids: ['a', 'b', 'both', 'e'], titles: ['Carbon price', 'Risk', 'Heat', 'Tax'], kinds: ['concept', 'concept', 'concept', 'concept'],
  folders: [['f1'], ['f1'], ['f1', 'f2'], ['f1']], hubs: [false, false, false, false], edges: [[0, 1], [0, 2], [3, 1]], lines: 'cat',
  sources: [[0], [1], [0, 1], [0]], materials: [{ id: 'm1', title: 'Lecture', topic: 0 }, { id: 'm2', title: 'Report', topic: null }],
  topics: [{ id: 't1', name: 'Prices' }], folder_names: whole.folder_names,
}
const calls = () => vi.mocked(api.request).mock.calls.flatMap(([request]) => request.path === '/kb/graph' ? [request] : [])
const key = (library: string, id?: string, by?: string) => [library, id, by === 'theme'].join('/')
const last = () => must(sheets.at(-1))
const canvas = (text: RegExp) => screen.findByLabelText(text)
const content = (selector: string) => document.querySelector(selector)?.textContent ?? ''
const islands = () => last().scene.islands.map(island => island.name)

beforeEach(() => {
  document.body.innerHTML = '<div class="kb-app"><div id="tb-mid"></div><aside class="kb-side__in"></aside><div id="root"></div></div>'
  sheets.length = 0
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const stored = new Map<string, Awaited<ReturnType<typeof loadPlaces>>>()
  vi.mocked(loadPlaces).mockImplementation(async (library, id, by) => stored.get(key(library, id, by)) ?? new Map())
  vi.mocked(savePlaces).mockImplementation(async (library, id, places, by) => { stored.set(key(library, id, by), places) })
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/kb/library') { return { state: 'ready', library_id: 'lib' } }
    if (path === '/kb/folders') { return [folder('f1', 'Climate'), folder('f2', 'Cities')] }
    return { id: 'a', title: 'Carbon price', blocks: [{ id: 'x', text: 'What a tonne costs.' }] }
  })
  vi.mocked(api.request).mockImplementation(async request => ({ ok: true, status: 200, data: request.query?.folder_id ? inside : whole }))
})
afterEach(() => {
  cleanup()
  window.dispatchEvent(new CustomEvent('paper:library-changed', { detail: null }))
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})
const show = async () => {
  render(<Graph />, { container: must(document.querySelector<HTMLElement>('#root')) })
  return canvas(/Graph of 6 pages and 4 links/)
}
const enter = async () => {
  await show()
  act(() => { last().options.onIsland?.('f1') })
  await canvas(/Graph of 4 pages and 2 links/)
}

it('shows folders as islands without folder overviews and automatic lists', async () => {
  await show()
  expect(last().scene.by).toBe('folder')
  expect(islands()).toEqual(['Cities', 'Climate', 'No folder'])
  expect(last().scene.between.map(item => item.page)).toEqual(['both'])
  expect(last().scene.bundles).toEqual([{ a: 'f2', b: 'f1', count: 2 }])
  expect(content('.tb-meta')).toMatch(/6\s*pages\s*4\s*links/)
  expect(screen.queryByRole('group', { name: 'Group by' })).toBeNull()
  expect(content('.g54-leg')).toMatch(/Concept.*Note.*In two folders/)
})

it('switches the kinds of lines on the spot', async () => {
  await show()
  const button = screen.getByRole('button', { name: 'Lines' })
  fireEvent.click(button)
  const menu = await screen.findByLabelText('Lines on the graph')
  const state = () => within(menu).getAllByRole('switch').map(item => [item.getAttribute('aria-label'), item.getAttribute('aria-checked')])
  expect(state()).toEqual([['Connections', 'true'], ['Links in the text', 'true'], ['Automatic lists', 'false']])
  fireEvent.click(within(menu).getByRole('switch', { name: 'Automatic lists' }))
  await canvas(/Graph of 6 pages and 6 links/)
  fireEvent.click(within(menu).getByRole('switch', { name: 'Connections' }))
  await canvas(/Graph of 6 pages and 4 links/)
  expect(last().scene.bundles).toEqual([])
  fireEvent.click(within(menu).getByRole('switch', { name: 'Links in the text' }))
  await canvas(/Graph of 6 pages and 2 links/)
  expect(state().map(([, on]) => on)).toEqual(['false', 'false', 'true'])
  expect(calls()).toHaveLength(1)
  expect(sheets.filter(sheet => !sheet.closed)).toHaveLength(1)
})

it('keeps the part of the sheet the reader looks at when the lines change, not when the folder does', async () => {
  await show()
  fireEvent.click(screen.getByRole('button', { name: 'Lines' }))
  const menu = await screen.findByLabelText('Lines on the graph')
  expect(last().options.view).toBeUndefined()
  fireEvent.click(within(menu).getByRole('switch', { name: 'Automatic lists' }))
  await canvas(/Graph of 6 pages and 6 links/)
  expect(last().options.view).toBeUndefined()
  last().moved = true
  fireEvent.click(within(menu).getByRole('switch', { name: 'Automatic lists' }))
  await canvas(/Graph of 6 pages and 4 links/)
  expect(last().options.view).toEqual({ x: 7, y: 8, k: 2 })
  last().moved = true
  act(() => { last().options.onIsland?.('f1') })
  await canvas(/Graph of 4 pages and 2 links/)
  expect(last().options.view).toBeUndefined()
  last().moved = true
  fireEvent.click(screen.getByRole('button', { name: 'By theme' }))
  await waitFor(() => expect(last().scene.by).toBe('theme'))
  expect(last().options.view).toBeUndefined()
})

it('opens a folder by the name of its island and groups it by material or by theme', async () => {
  await show()
  act(() => { last().options.onIsland?.('') })
  await act(async () => {})
  expect(calls()).toHaveLength(1)
  act(() => { last().options.onIsland?.('f1') })
  await canvas(/Graph of 4 pages and 2 links/)
  expect(calls().at(-1)?.query).toEqual({ view: 'compact', folder_id: 'f1' })
  expect(content('.tb-pick')).toContain('Climate')
  expect(last().scene.by).toBe('material')
  expect(islands()).toEqual(['Lecture', 'Report'])
  const group = screen.getByRole('group', { name: 'Group by' })
  const material = within(group).getByRole('button', { name: 'By material' }), theme = within(group).getByRole('button', { name: 'By theme' })
  expect([material, theme].map(button => button.getAttribute('aria-pressed'))).toEqual(['true', 'false'])
  expect(content('.g54-leg')).toContain('In two materials')
  fireEvent.click(theme)
  await waitFor(() => expect(last().scene.by).toBe('theme'))
  expect(islands()).toEqual(['Prices', 'No theme'])
  expect([material, theme].map(button => button.getAttribute('aria-pressed'))).toEqual(['false', 'true'])
  expect(content('.g54-leg')).not.toContain('In two')
  const count = calls().length
  act(() => { last().options.onIsland?.('t1') })
  await act(async () => {})
  expect(calls()).toHaveLength(count)
  expect(last().scene.by).toBe('theme')
})

it('keeps places of the library, of materials and of themes apart', async () => {
  await enter()
  const byMaterial = new Map([['a', { x: 1, y: 1 }]]), byTheme = new Map([['a', { x: 2, y: 2 }]])
  act(() => { last().options.onRest?.(byMaterial) })
  fireEvent.click(screen.getByRole('button', { name: 'By theme' }))
  await waitFor(() => expect(last().scene.by).toBe('theme'))
  await waitFor(() => expect(vi.mocked(loadPlaces).mock.calls).toContainEqual(['lib', 'f1', 'theme']))
  expect(last().options.places?.get('a')).toBeUndefined()
  act(() => { last().options.onRest?.(byTheme) })
  const saved = vi.mocked(savePlaces).mock.calls.map(([library, id, places, by]) => [library, id, places.get('a')?.x, by === 'theme'])
  expect(saved).toEqual([['lib', 'f1', 1, false], ['lib', 'f1', 2, true]])
  fireEvent.click(screen.getByRole('button', { name: 'By material' }))
  await waitFor(() => expect(last().scene.by).toBe('material'))
  expect(last().options.places?.get('a')).toEqual({ x: 1, y: 1 })
})

it('does not lose the places of notes while only concepts are shown', async () => {
  await show()
  act(() => { last().options.onRest?.(new Map(last().scene.graph.nodes.map((node, i) => [node.id, { x: i, y: 0 }]))) })
  fireEvent.click(must(document.querySelector('[data-gf=c]')))
  await canvas(/Graph of 5 pages and 4 links/)
  expect(last().scene.graph.nodes.every(node => node.kind === 'concept')).toBe(true)
  act(() => { last().options.onRest?.(new Map(last().scene.graph.nodes.map(node => [node.id, { x: 50, y: 0 }]))) })
  expect([...must(vi.mocked(savePlaces).mock.calls.at(-1))[2].keys()].sort()).toEqual(['a', 'b', 'both', 'c', 'd', 'n'])
})

it('finds a page by name, walks with the arrow keys and opens it', async () => {
  const sheet = await show()
  fireEvent.change(screen.getByRole('textbox', { name: 'Find a page' }), { target: { value: 'stREET' } })
  expect(last().select).toHaveBeenLastCalledWith('c')
  expect(document.querySelectorAll('[data-page]')).toHaveLength(1)
  fireEvent.change(screen.getByRole('textbox', { name: 'Find a page' }), { target: { value: '' } })
  expect(last().select).toHaveBeenLastCalledWith(null)
  expect(document.querySelector('[data-page=home]')).toBeNull()
  fireEvent.keyDown(sheet, { key: 'ArrowRight' })
  expect(last().select).toHaveBeenLastCalledWith('c')
  fireEvent.keyDown(sheet, { key: 'Enter' })
  expect(vi.mocked(go)).toHaveBeenLastCalledWith('wiki', { p: 'c' })
  act(() => { last().options.onOpen?.('b') })
  expect(vi.mocked(go)).toHaveBeenLastCalledWith('wiki', { p: 'b' })
})

it('counts pages, not folder overviews, when it decides that there is nothing to connect', async () => {
  vi.mocked(api.request).mockResolvedValue({ ok: true, status: 200, data: {
    ...whole, ids: ['a', 'b', 'home'], titles: ['A', 'B', 'Climate'], kinds: ['concept', 'concept', 'folder'], folders: [['f1'], ['f1'], ['f1']],
    hubs: [false, false, false], edges: [[0, 1]], lines: 't', sources: [[], [], []], materials: [], topics: [],
  } })
  render(<Graph />, { container: must(document.querySelector<HTMLElement>('#root')) })
  expect(await screen.findByRole('heading', { name: 'Nothing to connect yet' })).toBeTruthy()
  expect(sheets).toEqual([])
})

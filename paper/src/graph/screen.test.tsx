import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { get, go, send, toast } from '../core'
import { api } from '../shared/network'
import type { Atlas, Hit } from './atlas'
import Graph from './index'
import type { MapOptions } from './mapView'
import { loadPlaces, savePlaces } from './places'
import { must } from './testScenes'

vi.hoisted(() => { Object.assign(window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), skazPaper: {}, skaz: {} }) })
vi.mock('../core', async () => ({ ...await vi.importActual<object>('../core'), Icon: () => null, get: vi.fn(), go: vi.fn(), send: vi.fn(), toast: vi.fn() }))
vi.mock('../shared/network', async () => ({ ...await vi.importActual<object>('../shared/network'), api: { request: vi.fn() } }))
vi.mock('../shared/AnimalLoader', () => ({ AnimalLoader: () => null, LoadingOverlay: () => null }))
vi.mock('./places', () => ({ loadPlaces: vi.fn(), savePlaces: vi.fn() }))
vi.mock('../study/NewDeck', () => ({ default: ({ pages }: { pages?: Array<{ title: string }> }) => <div role="dialog" aria-label="New deck">{pages?.map(page => page.title).join(', ')}</div> }))
/** The sheet is tested on its own. Here: what the screen gives to it and what it does with the answers. */
interface Sheet {
  atlas: Atlas; options: MapOptions; closed: boolean; moved: boolean
  select: ReturnType<typeof vi.fn>; pick: ReturnType<typeof vi.fn<(ids: ReadonlySet<string>) => void>>; approach: ReturnType<typeof vi.fn>; fit: ReturnType<typeof vi.fn>; open: ReturnType<typeof vi.fn>
}
const sheets = vi.hoisted(() => [] as Array<Sheet>)
vi.mock('./mapView', () => ({
  mapView: (_canvas: HTMLCanvasElement, atlas: Atlas, options: MapOptions) => {
    const sheet: Sheet = { atlas, options, closed: false, moved: false, select: vi.fn(), pick: vi.fn(), approach: vi.fn(), fit: vi.fn(),
      open: vi.fn((hit: Hit) => { if (hit.kind === 'page') { options.onOpen?.(hit.id) } }) }
    sheets.push(sheet)
    const order = [...atlas.graph.nodes].sort((a, b) => b.degree - a.degree).map(node => node.id)
    return { ...sheet, camera: { x: 7, y: 8, k: 2 }, get moved() { return sheet.moved }, zoom: vi.fn(), repaint: vi.fn(), dispose: () => { sheet.closed = true },
      toward: (hit: Hit | null, dx: number, dy: number): Hit => ({ kind: 'page', id: order[hit ? (order.indexOf(hit.id) + dx + dy + order.length) % order.length : 0] ?? '' }) }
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
const key = (library: string, id?: string, by?: string) => [library, id, by === 'material'].join('/')
const last = () => must(sheets.at(-1))
const canvas = (text: RegExp) => screen.findByLabelText(text)
const content = (selector: string) => document.querySelector(selector)?.textContent ?? ''
const groups = () => last().atlas.areas.map(area => [area.name, area.groups.map(group => group.name)])
const groupOf = (page: string): Hit => ({ kind: 'group', id: must(last().atlas.home.get(page)) })
const change = async (step: () => void) => { await act(async () => { step() }) }
const press = (name: string) => change(() => { fireEvent.click(screen.getByRole('button', { name })) })
const card = () => within(must(document.querySelector<HTMLElement>('.kb-aside__sheet')))
const bar = () => screen.queryByRole('toolbar', { name: 'Selection actions' })
/** Headings and rows of a card. */
const rows = () => [...document.querySelectorAll('.g54-card h3, .g54-card .g54-ln')].map(item => item.tagName === 'H3' ? '# ' + item.textContent
  : [item.querySelector('.t')?.textContent, item.querySelector('small')?.textContent].join(' '))
const picked = () => [...must(last().pick.mock.calls.at(-1))[0]].sort((a, b) => a.localeCompare(b))
const steps = () => within(screen.getByRole('navigation', { name: 'Pages before this one' })).getAllByRole('button').map(button => button.textContent)
const pick = (...ids: Array<string>) => change(() => { last().options.onPick?.(ids) })
const use = (name: string) => change(() => { fireEvent.click(within(must(bar())).getByRole('button', { name })) })

beforeEach(() => {
  document.body.innerHTML = '<div class="kb-app"><div id="tb-mid"></div><aside class="kb-side__in"></aside><div id="root"></div><aside class="kb-aside__sheet"></aside></div>'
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
const choose = (hit: Hit | null) => change(() => { last().options.onSelect?.(hit) })
const enter = async () => {
  await choose({ kind: 'area', id: 'f1' })
  await press('Open folder')
  return canvas(/Graph of 4 pages and 2 links/)
}

it('shows themes inside folders without folder overviews and automatic lists', async () => {
  await show()
  expect(groups()).toEqual([['Cities', ['Streets']], ['Climate', ['Prices', 'No theme']], ['No folder', ['No theme']]])
  expect(last().atlas.between.map(item => item.page)).toEqual(['both'])
  expect(last().atlas.ties).toEqual([{ a: 'f2', b: 'f1', count: 2 }])
  expect(content('.tb-meta')).toMatch(/6\s*pages\s*4\s*links/)
  expect(screen.queryByRole('group', { name: 'Group by' })).toBeNull()
  expect(content('.g54-leg')).toMatch(/Concept.*Note.*In two folders/)
  expect(calls()).toHaveLength(1)
})

it('switches the kinds of lines on the spot and moves neither pages nor the sheet', async () => {
  await show()
  fireEvent.click(screen.getByRole('button', { name: 'Lines' }))
  const menu = await screen.findByLabelText('Lines on the graph')
  const flip = (name: string) => fireEvent.click(within(menu).getByRole('switch', { name }))
  const state = () => within(menu).getAllByRole('switch').map(item => [item.getAttribute('aria-label'), item.getAttribute('aria-checked')])
  expect(state()).toEqual([['Connections', 'true'], ['Links in the text', 'true'], ['Automatic lists', 'false']])
  act(() => { last().options.onRest?.(new Map([['a', { x: 1, y: 2 }]])) })
  expect(last().options.view).toBeUndefined()
  flip('Automatic lists')
  await canvas(/Graph of 6 pages and 6 links/)
  expect(last().options.view).toBeUndefined()
  expect(last().options.places?.get('a')).toEqual({ x: 1, y: 2 })
  last().moved = true
  flip('Connections')
  await canvas(/Graph of 6 pages and 4 links/)
  expect(last().options.view).toEqual({ x: 7, y: 8, k: 2 })
  expect(last().atlas.ties).toEqual([])
  expect(calls()).toHaveLength(1)
  expect(sheets.filter(sheet => !sheet.closed)).toHaveLength(1)
  last().moved = true
  await enter()
  expect(last().options.view).toBeUndefined()
})

it('opens a folder from its card and groups it by theme first', async () => {
  await show()
  await enter()
  expect(calls().at(-1)?.query).toEqual({ view: 'compact', folder_id: 'f1' })
  expect(content('.tb-pick')).toContain('Climate')
  expect(document.querySelector('.g54-card')).toBeNull()
  expect(groups()).toEqual([['', ['Prices', 'No theme']]])
  const group = screen.getByRole('group', { name: 'Group by' })
  expect(within(group).getAllByRole('button').map(button => [button.textContent, button.getAttribute('aria-pressed')])).toEqual([['By theme', 'true'], ['By material', 'false']])
  const count = calls().length
  await press('By material')
  await waitFor(() => expect(groups()).toEqual([['', ['Lecture', 'Report']]]))
  expect(calls()).toHaveLength(count)
  expect(content('.g54-leg')).not.toContain('In two')
})

it('does not offer themes when a folder has none', async () => {
  vi.mocked(api.request).mockImplementation(async request => ({ ok: true, status: 200, data: { ...request.query?.folder_id ? inside : whole, materials: whole.materials.map(item => ({ ...item, topic: null })), topics: [] } }))
  await show()
  expect(groups()).toEqual([['Cities', ['Atlas']], ['Climate', ['Lecture', 'Report']], ['No folder', ['No material']]])
  await choose(groupOf('a'))
  expect(content('.where')).toBe('Material · Climate · 1 page')
  await enter()
  expect(screen.queryByRole('group', { name: 'Group by' })).toBeNull()
  expect(groups()).toEqual([['', ['Lecture', 'Report']]])
})

it('keeps places of the library, of themes and of materials apart', async () => {
  await show(); await enter()
  const byTheme = new Map([['a', { x: 1, y: 1 }]]), byMaterial = new Map([['a', { x: 2, y: 2 }]])
  act(() => { last().options.onRest?.(byTheme) })
  await press('By material')
  await waitFor(() => expect(vi.mocked(loadPlaces).mock.calls).toContainEqual(['lib', 'f1', 'material']))
  await waitFor(() => expect(groups()).toEqual([['', ['Lecture', 'Report']]]))
  expect(last().options.places?.get('a')).toBeUndefined()
  act(() => { last().options.onRest?.(byMaterial) })
  expect(vi.mocked(savePlaces).mock.calls.map(([library, id, places, by]) => [library, id, places.get('a')?.x, by])).toEqual([['lib', 'f1', 1, 'theme'], ['lib', 'f1', 2, 'material']])
  await press('By theme')
  await waitFor(() => expect(last().options.places?.get('a')).toEqual({ x: 1, y: 1 }))
})

it('does not lose the places of notes while only concepts are shown', async () => {
  await show()
  act(() => { last().options.onRest?.(new Map(last().atlas.graph.nodes.map((node, i) => [node.id, { x: i, y: 0 }]))) })
  fireEvent.click(must(document.querySelector('[data-gf=c]')))
  await canvas(/Graph of 5 pages and 4 links/)
  expect(last().atlas.graph.nodes.every(node => node.kind === 'concept')).toBe(true)
  act(() => { last().options.onRest?.(new Map(last().atlas.graph.nodes.map(node => [node.id, { x: 50, y: 0 }]))) })
  expect([...must(vi.mocked(savePlaces).mock.calls.at(-1))[2].keys()].sort()).toEqual(['a', 'b', 'both', 'c', 'd', 'n'])
})

it('says what a folder and a theme hold and what they are linked to, and leads there', async () => {
  await show()
  await choose({ kind: 'area', id: 'f1' })
  expect(content('.where')).toBe('Folder · 3 pages')
  expect(content('.g54-card h2')).toBe('Climate')
  expect(rows()).toEqual(['# Linked to', 'Cities 2', '# Themes', 'Prices 1', 'No theme 1', '# Main pages', 'Carbon price 2', 'Risk 2', 'Heat 0'])
  await change(() => { fireEvent.click(card().getByRole('button', { name: 'Zoom in' })) })
  expect(last().approach).toHaveBeenLastCalledWith({ kind: 'area', id: 'f1' })
  fireEvent.click(card().getByRole('button', { name: /^Prices/ }))
  await waitFor(() => expect(content('.where')).toBe('Theme · Climate · 1 page'))
  expect(last().select).toHaveBeenLastCalledWith(groupOf('a'))
  expect(rows()).toEqual(['# Linked to', 'No theme 1', 'Streets · Cities 1', '# Main pages', 'Carbon price 2'])
  fireEvent.click(card().getByRole('button', { name: /^Streets/ }))
  await waitFor(() => expect(content('.g54-card h2')).toBe('Streets'))
  fireEvent.click(card().getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(document.querySelector('.g54-card')).toBeNull())
  expect(last().select).toHaveBeenLastCalledWith(null)
})

it('finds a page by name, walks with the arrow keys and goes inside with Enter', async () => {
  const sheet = await show(), find = screen.getByRole('textbox', { name: 'Find a page' })
  fireEvent.change(find, { target: { value: 'stREET' } })
  expect(last().select).toHaveBeenLastCalledWith({ kind: 'page', id: 'c' })
  expect(document.querySelectorAll('[data-page]')).toHaveLength(1)
  fireEvent.change(find, { target: { value: '' } })
  expect(last().select).toHaveBeenLastCalledWith(null)
  expect(document.querySelector('[data-page=home]')).toBeNull()
  fireEvent.keyDown(sheet, { key: 'ArrowRight' })
  expect(last().select).toHaveBeenLastCalledWith({ kind: 'page', id: 'c' })
  fireEvent.keyDown(sheet, { key: 'ArrowDown' })
  const next = must(vi.mocked(last().select).mock.calls.at(-1))[0]
  expect(next).not.toEqual({ kind: 'page', id: 'c' })
  await choose({ kind: 'page', id: 'c' })
  await change(() => { fireEvent.keyDown(sheet, { key: 'Enter' }) })
  expect(screen.getByRole('heading', { name: 'Street width' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'On the map' })).toBeTruthy()
})

it('shows the links of a page, walks along them and returns to the map', async () => {
  await show()
  await choose({ kind: 'page', id: 'b' })
  expect(content('.where')).toBe('Concept · 2 links')
  await press('Show links')
  const middle = () => content('.g62-core h2')
  expect(middle()).toBe('Risk')
  expect(document.querySelector('.g54-card')).toBeNull()
  expect(last().closed).toBe(true)
  await change(() => { fireEvent.click(must(document.querySelector('.g62-around [data-page=c]'))) })
  expect(middle()).toBe('Street width')
  await change(() => { fireEvent.click(must(document.querySelector('.g62-around [data-page=d]'))) })
  expect(steps()).toEqual(['Risk', 'Street width'])
  await press('Risk')
  expect(middle()).toBe('Risk')
  expect(screen.queryByRole('navigation', { name: 'Pages before this one' })).toBeNull()
  // The list on the left moves through the links as well.
  await change(() => { fireEvent.click(must(document.querySelector('.kb-side__in [data-page=a]'))) })
  expect(middle()).toBe('Carbon price')
  const opened = sheets.length
  await press('On the map')
  expect(sheets).toHaveLength(opened + 1)
  expect(last().select).toHaveBeenLastCalledWith({ kind: 'page', id: 'a' })
  expect(content('.g54-card h2')).toBe('Carbon price')
  act(() => { last().options.onOpen?.('b') })
  expect(middle()).toBe('Risk')
})

describe('selected pages', () => {

  it('gather from the frame, a card and the links, and let go of what is already there', async () => {
    await show()
    expect(bar()).toBeNull()
    const frame = screen.getByRole('button', { name: 'Select' })
    fireEvent.click(frame)
    expect(frame.getAttribute('aria-pressed')).toBe('true')
    expect(last().options.framing?.()).toBe(true)
    await pick('a', 'b')
    expect(frame.getAttribute('aria-pressed')).toBe('false')
    expect(last().options.framing?.()).toBe(false)
    expect(bar()?.textContent).toContain('2 selected')
    expect(must(document.querySelector<HTMLElement>('.g54')).dataset.picked).toBe('true')
    await pick('b', 'c')
    expect(picked()).toEqual(['a', 'b', 'c'])
    await pick('b')
    expect(picked()).toEqual(['a', 'c'])
    await choose({ kind: 'area', id: 'f1' })
    await press('Select pages')
    expect(picked()).toEqual(['a', 'b', 'both', 'c'])
    act(() => { last().options.onOpen?.('c') })
    expect(bar()?.textContent).toContain('4 selected')
    await change(() => { fireEvent.click(must(document.querySelector('.g62-around [data-page=d]')), { metaKey: true }) })
    expect(bar()?.textContent).toContain('5 selected')
    fireEvent.click(within(must(bar())).getByRole('button', { name: 'Clear selection' }))
    expect(bar()).toBeNull()
  })

  it('are only those on the sheet, and stay behind when the folder changes', async () => {
    await show()
    await pick('a', 'n')
    fireEvent.click(must(document.querySelector('[data-gf=c]')))
    await canvas(/Graph of 5 pages and 4 links/)
    expect(bar()?.textContent).toContain('1 selected')
    await enter()
    expect(bar()).toBeNull()
  })

  it('go to a new chat, to cards and to the clipboard', async () => {
    const copyText = vi.fn(async () => {})
    Object.assign(window, { skazPaper: { copyText } })
    await show()
    await pick('a', 'c')
    await use('Copy')
    expect(copyText).toHaveBeenCalledWith('Carbon price\nStreet width')
    await use('Make cards')
    expect((await screen.findByRole('dialog', { name: 'New deck' })).textContent).toBe('Carbon price, Street width')
    await use('Ask')
    expect(vi.mocked(go)).toHaveBeenLastCalledWith('chats', { p: 'a,c' })
  })

  it('say in words how many pages a chat and a deck can take', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => 'x' + i)
    vi.mocked(api.request).mockResolvedValue({ ok: true, status: 200, data: { ...whole, ids, titles: ids, kinds: ids.map(() => 'concept'), folders: ids.map(() => ['f1']), hubs: ids.map(() => false), edges: [[0, 1]], lines: 't', sources: ids.map(() => []) } })
    render(<Graph />, { container: must(document.querySelector<HTMLElement>('#root')) })
    await canvas(/Graph of 60 pages/)
    await pick(...ids)
    fireEvent.click(within(must(bar())).getByRole('button', { name: 'Ask' }))
    expect(vi.mocked(toast)).toHaveBeenLastCalledWith('A chat takes up to 16 pages at once. You have 60.')
    fireEvent.click(within(must(bar())).getByRole('button', { name: 'Make cards' }))
    expect(vi.mocked(toast)).toHaveBeenLastCalledWith('A deck takes up to 50 pages at once. You have 60.')
    expect(vi.mocked(go)).not.toHaveBeenCalled()
  })

  it('leave the graph after they are deleted', async () => {
    vi.mocked(send).mockResolvedValue({ undo_id: 'u', page: { title: 'Carbon price' } })
    await show()
    await pick('a', 'c')
    await change(() => { fireEvent.click(within(must(bar())).getByRole('button', { name: 'Delete' })) })
    const dialog = await screen.findByRole('dialog', { name: 'Delete 2 pages?' })
    const { ids, titles, kinds, folders, hubs, sources } = whole, stay = [1, 3, 4, 5, 6]
    const only = <T,>(list: ReadonlyArray<T>) => stay.map(i => must(list[i]))
    vi.mocked(api.request).mockResolvedValue({ ok: true, status: 200, data: { ...whole, ids: only(ids), titles: only(titles), kinds: only(kinds), folders: only(folders), hubs: only(hubs), sources: only(sources), edges: [], lines: '' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete pages' }))
    await canvas(/Graph of 4 pages and 0 links/)
    expect(vi.mocked(send).mock.calls.map(([method, path]) => [method, path])).toEqual([['DELETE', '/kb/wiki/pages/a'], ['DELETE', '/kb/wiki/pages/c']])
    expect(bar()).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

it('Esc puts down the frame, then the card, then the selection, then shows everything', async () => {
  const sheet = await show()
  await choose({ kind: 'page', id: 'a' })
  await change(() => { last().options.onPick?.(['b']) })
  fireEvent.click(screen.getByRole('button', { name: 'Select' }))
  const escape = () => change(() => { fireEvent.keyDown(sheet, { key: 'Escape' }) })
  await escape()
  expect(screen.getByRole('button', { name: 'Select' }).getAttribute('aria-pressed')).toBe('false')
  expect(document.querySelector('.g54-card')).not.toBeNull()
  await escape()
  expect(document.querySelector('.g54-card')).toBeNull()
  expect(bar()).not.toBeNull()
  await escape()
  expect(bar()).toBeNull()
  expect(last().fit).not.toHaveBeenCalled()
  await escape()
  expect(last().fit).toHaveBeenCalledOnce()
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

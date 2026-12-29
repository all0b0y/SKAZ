import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { go } from '../core'
import { Around } from './Around'
import { atlasOf } from './atlas'
import { graphOf, must } from './testScenes'
import type { Draft, Link } from './testScenes'

vi.hoisted(() => { Object.assign(window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), skazPaper: {}, skaz: {} }) })
vi.mock('../core', async () => ({ ...await vi.importActual<object>('../core'), Icon: () => null, go: vi.fn() }))

let height = 780
let measure: Array<() => void> = []
beforeEach(() => {
  height = 780
  measure = []
  vi.stubGlobal('ResizeObserver', class { constructor(call: () => void) { measure.push(call) } observe() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1100)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height)
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.mocked(go).mockClear() })

const topics = { m1: 'prices', m2: 'streets', m3: 'heat', m4: 'water', m5: 'noise' }
const page = (id: string, material: string, folder = 'city'): Draft => ({ id, title: 'Page ' + id, folder_ids: [folder], material_ids: [material] })
const pages = [
  page('hub', 'm1'), ...Array.from({ length: 30 }, (_, i) => page('p' + i, 'm1')), ...Array.from({ length: 5 }, (_, i) => page('s' + i, 'm2')),
  page('law0', 'm1', 'law'), page('law1', 'm1', 'law'), page('h', 'm3'), page('w', 'm4'), page('n', 'm5'), page('away', 'm5'),
]
const links: Array<Link> = [...pages.slice(1, -1).map((item): Link => ['hub', item.id, 'text']), ['s0', 's1', 'text'], ['s0', 'p3', 'connection'], ['p3', 'away', 'text']]
const atlas = atlasOf(graphOf(pages, links, topics), 'folder')

type Props = Parameters<typeof Around>[0]
function show(props: Partial<Props> = {}) {
  const calls = { go: vi.fn(), pick: vi.fn(), map: vi.fn() }
  render(<Around atlas={atlas} id="hub" trail={[]} picked={new Set()} {...calls} {...props} />)
  return calls
}
const sections = () => screen.getAllByRole('region').map(section => {
  const rows = within(section).queryAllByRole('button').filter(button => button.dataset.page)
  return { name: must(section.getAttribute('aria-label')), count: section.querySelector('small')?.textContent, rows: rows.map(row => must(row.dataset.page)), more: within(section).queryByRole('button', { name: /more$/ }) }
})
const row = (id: string) => must(document.querySelector<HTMLButtonElement>(`[data-page="${id}"]`))

it('puts a page in the middle and its links around it by theme and folder', () => {
  show()
  const core = screen.getByRole('heading', { name: 'Page hub' })
  expect(must(core.parentElement).textContent).toMatch(/Prices.*City.*40 links/)
  expect(sections().map(({ name, count }) => [name, count])).toEqual([['Prices, City', '30'], ['Streets, City', '5'], ['Prices, Law', '2'], ['Other themes', '3']])
  // The most linked pages of a theme come first.
  expect(must(sections()[0]).rows[0]).toBe('p3')
  expect(must(sections()[1]).rows.slice(0, 2)).toEqual(['s0', 's1'])
})

it('fits the window: long themes are cut and open in place', () => {
  height = 620
  show()
  const [first, second] = sections()
  expect(must(first).rows.length).toBeLessThan(30)
  expect(must(first).more?.textContent).toBe(30 - must(first).rows.length + ' more')
  expect(must(second).rows).toHaveLength(5)
  const bottom = () => Math.max(...screen.getAllByRole('region').map(section => Number.parseFloat(section.style.top) + 30 * (2 + must(sections()[screen.getAllByRole('region').indexOf(section)]).rows.length)))
  expect(bottom()).toBeLessThan(620)
  height = 1000; act(() => { for (const call of measure) {call()} })
  expect(must(sections()[0]).rows.length).toBeGreaterThan(must(first).rows.length - 1)
  fireEvent.click(must(must(sections()[0]).more))
  expect(must(sections()[0]).rows).toHaveLength(30)
})

it('moves to another page and back along the way already taken', () => {
  const calls = show({ trail: ['s1', 's0', 'h', 'w', 'n', 'law0'] })
  const steps = screen.getByRole('navigation', { name: 'Pages before this one' })
  expect(within(steps).getAllByRole('button').map(button => button.textContent)).toEqual(['Page s0', 'Page h', 'Page w', 'Page n', 'Page law0'])
  fireEvent.click(within(steps).getByRole('button', { name: 'Page w' }))
  fireEvent.click(row('s0'))
  expect(calls.go.mock.calls).toEqual([['w'], ['s0']])
  expect(calls.pick).not.toHaveBeenCalled()
})

it('selects a row with ⌘ or Shift instead of moving there', () => {
  const calls = show({ picked: new Set(['s1']) })
  fireEvent.click(row('s0'), { metaKey: true })
  fireEvent.click(row('h'), { shiftKey: true })
  expect(calls.pick.mock.calls).toEqual([[['s0']], [['h']]])
  expect(calls.go).not.toHaveBeenCalled()
  expect(row('s1').getAttribute('aria-pressed')).toBe('true')
  expect(row('s0').getAttribute('aria-pressed')).toBe('false')
})

it('leaves bright only the rows that are linked to the one under the pointer', () => {
  show()
  const off = (id: string) => row(id).dataset.off
  fireEvent.mouseEnter(row('s0'))
  expect(['s0', 's1', 'p3', 's2', 'h'].map(off)).toEqual(['false', 'false', 'false', 'true', 'true'])
  fireEvent.mouseLeave(row('s0'))
  expect(['s2', 'h'].map(off)).toEqual(['false', 'false'])
})

it('opens the page, returns to the map with a button or Esc', () => {
  const calls = show()
  fireEvent.click(screen.getByRole('button', { name: 'Open page' }))
  expect(vi.mocked(go)).toHaveBeenLastCalledWith('wiki', { p: 'hub' })
  fireEvent.click(screen.getByRole('button', { name: 'On the map' }))
  fireEvent.keyDown(row('s0'), { key: 'Escape' })
  expect(calls.map).toHaveBeenCalledTimes(2)
})

it('says when a page has no links on this sheet', () => {
  const alone = atlasOf(graphOf([page('hub', 'm1'), page('x', 'm2')], [], topics), 'folder')
  show({ atlas: alone })
  expect(screen.queryAllByRole('region')).toEqual([])
  expect(must(screen.getByRole('heading', { name: 'Page hub' }).parentElement).textContent).toContain('0 links')
})

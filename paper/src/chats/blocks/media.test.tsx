import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { get, go } from '../../core'
import type { KbAnswerBlockPart, KbCitation, KbMomentBlock, KbPageRegionBlock, KbPlayback } from '../../types'
import Moment from './moment'
import PageRegion from './page_region'

vi.mock('../../core', async () => ({
  useData:(await import('../../shared/network')).useData, get: vi.fn(), go: vi.fn(), Icon: () => null,
}))
vi.mock('../../wiki/Reader', () => ({ask:vi.fn()}))
afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

const common = { id: 'source', title: null, material_id: 'mat-demo', src: [0], agent: false }
const page: KbPageRegionBlock = { ...common, kind: 'page_region', page: 76, box: [0.1, 0.25, 0.5, 0.2], caption: 'Table' }
const clip: KbMomentBlock = { ...common, kind: 'moment', start_ms: 1_102_000, end_ms: 1_120_000, text: 'A recording.' }
const recording: KbPlayback = { kind: 'file', url: 'skaz-media://library/mat-demo?size=200&mtime=10',
  file_state: 'found', path: null, stills: 'not_allowed', duration_ms: 1_200_000, chapters: [] }

function props<T extends KbPageRegionBlock | KbMomentBlock>(block: T, changes?: Partial<KbCitation>) {
  const citation = { material_id: 'mat-demo', seg: 3, material_title: 'Lecture', available: true,
    page: block.kind === 'page_region' ? 76 : null, start_ms: block.kind === 'moment' ? clip.start_ms : null,
    end_ms: block.kind === 'moment' ? clip.end_ms : null, ...changes }
  const part: KbAnswerBlockPart = { type: 'answer_block', id: 'b1', state: 'ready', block, hidden: 0,
    markdown: null, raw: null, error: null, beside: false, link: null, sources: [{type: 'cite', citation}] }
  return { block, part, refs: () => <span>Source 1</span> }
}

it('crops the verified page in the reader and opens the same cited fragment', async () => {
  vi.mocked(get).mockResolvedValueOnce({ page: 76, width: 1000, height: 1200, image: 'data:image/webp;base64,' })
  render(<PageRegion {...props(page)} />)
  const crop = await screen.findByRole('img', {name: 'Original · p. 76'})
  expect(get).toHaveBeenCalledWith('/kb/materials/mat-demo/pages/76', {width: 1250})
  expect(crop.getAttribute('viewBox')).toBe('100 300 500 240')
  expect(screen.getByText('Source 1')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Open the page' }))
  expect(go).toHaveBeenCalledWith('materials', {m: 'mat-demo', seg: 3})
})

it('does not fetch a crop or media for a missing, changed or unrelated citation', () => {
  render(<>
    <PageRegion {...props(page, {page: 75})}/>
    <PageRegion {...props({...page, box: [0.9, 0.1, 0.5, 0.5]})}/>
    <Moment {...props(clip, {available:false})}/>
    <Moment {...props(clip, {material_id:'mat-other'})}/>
    <Moment {...props(clip, {end_ms:clip.end_ms - 1})}/>
  </>)
  expect(screen.queryByRole('button')).toBeNull()
  expect(get).not.toHaveBeenCalled()
  expect(screen.getAllByText(/Source unavailable/)).toHaveLength(5)
})

it('plays only on demand, pauses, resumes, stops at the end and releases on unmount', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.mocked(get).mockResolvedValue(recording)
  const view = render(<Moment {...props(clip)} />)
  expect(get).not.toHaveBeenCalled()
  const button = screen.getByRole('button', {name:'Play from 18:22'})
  expect(view.container.querySelectorAll('.wv i')).toHaveLength(96)
  expect(screen.getByText(/Lecture · 18:22–18:40/)).toBeTruthy()
  await act(async () => {fireEvent.click(button)})
  expect(get).toHaveBeenCalledWith('/kb/materials/mat-demo/playback')
  const audio = view.container.querySelector('audio')!
  expect(audio.src).toBe(recording.url)
  expect(audio.currentTime).toBe(1102)
  expect(play).toHaveBeenCalledOnce()
  audio.currentTime = 1111
  fireEvent.timeUpdate(audio)
  expect(view.container.querySelectorAll('.wv i.on')).toHaveLength(48)
  fireEvent.click(screen.getByRole('button', {name:'Pause'}))
  expect(pause).toHaveBeenCalledOnce()
  await act(async () => {fireEvent.click(button)})
  expect(audio.currentTime).toBe(1111)
  audio.currentTime = 1120
  fireEvent.timeUpdate(audio)
  expect(pause).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('button', {name:'Play from 18:22'})).toBeTruthy()
  await act(async () => {fireEvent.click(button)})
  view.unmount()
  expect(pause).toHaveBeenCalledTimes(3)
  expect(audio.hasAttribute('src')).toBe(false)
})

it.each([null, 'https://example.invalid/demo', 'skaz-media://library/mat-other?size=200&mtime=10'])(
  'does not play unavailable or foreign media (%s)', async url => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.mocked(get).mockResolvedValueOnce({...recording,url})
    render(<Moment {...props(clip)} />)
    await act(async () => {fireEvent.click(screen.getByRole('button', {name:'Play from 18:22'}))})
    expect(play).not.toHaveBeenCalled()
    expect(screen.getByText('Recording unavailable')).toBeTruthy()
  })

it('ignores a playback manifest that arrives after unmount', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  let finish!: (data: KbPlayback) => void
  vi.mocked(get).mockReturnValueOnce(new Promise<KbPlayback>(resolve => { finish = resolve }))
  const view = render(<Moment {...props(clip)} />)
  fireEvent.click(screen.getByRole('button'))
  expect(screen.getByRole('button').querySelector('.animal-loader[data-size="icon"]')).toBeTruthy()
  view.unmount()
  await act(async () => {finish(recording)})
  expect(play).not.toHaveBeenCalled()
})

it('seeks again if the browser reset the position while loading, and stops on a short track', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.mocked(get).mockResolvedValueOnce({...recording,duration_ms:null})
  const view = render(<Moment {...props(clip)} />)
  await act(async () => {fireEvent.click(screen.getByRole('button'))})
  const audio = view.container.querySelector('audio')!
  audio.currentTime = 0
  fireEvent.loadedMetadata(audio)
  expect(audio.currentTime).toBe(1102)
  Object.defineProperty(audio, 'duration', {value: 1110, configurable: true})
  fireEvent.loadedMetadata(audio)
  expect(pause).toHaveBeenCalledOnce()
  expect(screen.getByText('Recording unavailable')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', {name:'Open material'}))
  expect(go).toHaveBeenCalledWith('materials', {m:'mat-demo',seg:3,t:1_102_000})
  view.unmount()
})

it('keeps a readable citation if the stored page cannot be retrieved', async () => {
  vi.mocked(get).mockRejectedValueOnce(new Error('Page unavailable'))
  render(<PageRegion {...props({...page, page: 77}, {page: 77})} />)
  expect(await screen.findByText('Page unavailable')).toBeTruthy()
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByText('Source 1')).toBeTruthy()
})

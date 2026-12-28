import {act,cleanup,render,screen} from '@testing-library/react'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {FADE_MS,PondStart} from './PondStart'
import {mountScene} from './animalScene'
import {mountPond} from './pondScene'

vi.mock('./animalScene',()=>({mountScene:vi.fn()}))
vi.mock('./pondScene',()=>({mountPond:vi.fn()}))
const pond = vi.mocked(mountPond)
const animal = vi.mocked(mountScene)
const look = {theme:'light',motion:'full',animals:true,zoo:['butterfly','koi'],zooScene:'pond'} as const
type Change = {theme?:'dark'|'light',motion?:'calm'|'full'|'off',animals?:boolean,zoo?:Array<string>,zooScene?:string}
const start = (waiting:boolean,change:Change={})=><PondStart waiting={waiting} look={{...look,zoo:[...look.zoo],...change}}/>
const arrived = ()=>act(async()=>{await vi.dynamicImportSettled()})
const scene = ()=>document.querySelector('.pond-start')

beforeEach(()=>{pond.mockReset(); animal.mockReset()})
afterEach(()=>{cleanup(); vi.useRealTimers(); localStorage.removeItem('paper.bootAnimal')})

it('opens SKAZ with the pond at once, and says so to a screen reader',async()=>{
  const timer = vi.spyOn(window,'setTimeout')
  render(start(true))
  expect(screen.getByRole('status',{name:'Loading SKAZ'})).toBe(scene())
  expect(timer).not.toHaveBeenCalledWith(expect.any(Function),120)
  await arrived()
  expect(pond).toHaveBeenCalledTimes(1)
  expect(pond.mock.calls[0]?.[0]).toBe(scene())
  expect(pond.mock.calls[0]?.[1]).toMatchObject({dark:false,moving:true,zoo:['butterfly','koi']})
  expect(animal).not.toHaveBeenCalled()
  timer.mockRestore()
})

it('gives way to the library: it fades without blocking it and then is gone',async()=>{
  const view = render(start(true))
  await arrived()
  vi.useFakeTimers()
  view.rerender(start(false))
  expect(scene()?.hasAttribute('data-leaving')).toBe(true)
  expect(scene()?.getAttribute('aria-hidden')).toBe('true')
  expect(screen.queryByRole('status')).toBeNull()
  expect(pond.mock.calls[0]?.[2].aborted).toBe(false)
  act(()=>{vi.advanceTimersByTime(FADE_MS)})
  expect(scene()).toBeNull()
  expect(pond.mock.calls[0]?.[2].aborted).toBe(true)
})

it('comes back when the library closes again, even in the middle of the fade',async()=>{
  const view = render(start(true))
  await arrived()
  vi.useFakeTimers()
  view.rerender(start(false))
  act(()=>{vi.advanceTimersByTime(FADE_MS/2)})
  view.rerender(start(true))
  act(()=>{vi.advanceTimersByTime(FADE_MS*2)})
  expect(screen.getByRole('status',{name:'Loading SKAZ'}).hasAttribute('data-leaving')).toBe(false)
  view.rerender(start(false))
  act(()=>{vi.advanceTimersByTime(FADE_MS)})
  expect(scene()).toBeNull()
})

it('draws nothing when the library is already open',async()=>{
  render(start(false))
  await arrived()
  expect(scene()).toBeNull()
  expect(pond).not.toHaveBeenCalled()
})

it.each(['calm','off'] as const)('with motion «%s» the picture is still and leaves without a fade',async motion=>{
  const view = render(start(true,{motion}))
  await arrived()
  expect(pond.mock.calls[0]?.[1]).toMatchObject({moving:false})
  view.rerender(start(false,{motion}))
  expect(scene()).toBeNull()
})

it('follows a change of theme and clears the previous drawing',async()=>{
  const view = render(start(true))
  await arrived()
  view.rerender(start(true,{theme:'dark'}))
  await arrived()
  expect(pond.mock.calls[0]?.[2].aborted).toBe(true)
  expect(pond.mock.calls[1]?.[1]).toMatchObject({dark:true})
  view.unmount()
  expect(pond.mock.calls[1]?.[2].aborted).toBe(true)
})

it('keeps the earlier loader where the user turned the animals or the pond off',async()=>{
  const view = render(start(true,{zooScene:'sheet'}))
  await arrived()
  expect(pond).not.toHaveBeenCalled()
  expect(scene()).toBeNull()
  expect(screen.getByRole('status',{name:'Loading SKAZ'}).querySelector('canvas')).toBeTruthy()
  view.rerender(start(true,{animals:false}))
  await arrived()
  expect(pond).not.toHaveBeenCalled()
  expect(screen.getByRole('status',{name:'Loading SKAZ'})).toBeTruthy()
  view.rerender(start(false,{animals:false}))
  expect(screen.queryByRole('status')).toBeNull()
})

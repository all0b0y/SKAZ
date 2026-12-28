import {act,cleanup,render,screen} from '@testing-library/react'
import {afterEach,expect,it,vi} from 'vitest'
import {AnimalLoader,LoaderAppearance} from './AnimalLoader'
import {mountScene} from './animalScene'

vi.mock('./animalScene',()=>({mountScene:vi.fn()}))
const mount = vi.mocked(mountScene)
const look = {theme:'light',motion:'full',animals:true} as const

afterEach(()=>{
  cleanup()
  mount.mockReset()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.removeItem('paper.bootAnimal')
})

it('leaves fast operations alone and cancels a late start on unmount',async()=>{
  vi.useFakeTimers()
  const view = render(<LoaderAppearance.Provider value={{...look,zoo:['koi']}}>
    <AnimalLoader size="panel" label="Loading papers…"/>
  </LoaderAppearance.Provider>)
  expect(screen.getByRole('status',{name:'Loading papers…'})).toBeTruthy()
  await act(async()=>{await vi.advanceTimersByTimeAsync(119)})
  expect(mount).not.toHaveBeenCalled()
  view.unmount()
  await act(async()=>{await vi.advanceTimersByTimeAsync(500)})
  expect(mount).not.toHaveBeenCalled()
})

function show(enabled:boolean,calm:boolean,label:string) {
  return <LoaderAppearance.Provider value={{...look,animals:enabled,zoo:['crane','koi'],motion:calm?'calm':'full'}}>
    <AnimalLoader size="page" label={label} eager/>
  </LoaderAppearance.Provider>
}

it('starts on the first screen, avoids the previous launch and cleans up on a preference change',async()=>{
  localStorage.setItem('paper.bootAnimal','crane')
  const view = render(show(true,false,'Loading'))
  await act(async()=>{await vi.dynamicImportSettled()})
  expect(mount.mock.calls[0]?.slice(1,4)).toEqual(['koi',false,true])
  expect(localStorage.getItem('paper.bootAnimal')).toBe('koi')
  view.rerender(show(true,false,'Preparing'))
  expect(mount).toHaveBeenCalledTimes(1)
  view.rerender(show(true,true,'Preparing'))
  await act(async()=>{await vi.dynamicImportSettled()})
  expect(mount.mock.calls[0]?.[4].signal.aborted).toBe(true)
  expect(mount.mock.calls[1]?.slice(1,4)).toEqual(['koi',false,false])
  view.rerender(show(false,true,'Preparing'))
  expect(mount.mock.calls[1]?.[4].signal.aborted).toBe(true)
  expect(mount).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('status',{name:'Preparing'})).toBeTruthy()
})

it('keeps compact indicators decorative and honors the selected species in dark mode',async()=>{
  const view = render(<LoaderAppearance.Provider value={{...look,theme:'dark',zoo:['moth']}}>
    <button type="button"><AnimalLoader size="icon"/> Save</button>
    <span role="status"><AnimalLoader size="inline"/> Saving</span>
  </LoaderAppearance.Provider>)
  expect(screen.getByRole('button',{name:'Save'})).toBeTruthy()
  expect(screen.getAllByRole('status')).toHaveLength(1)
  expect(view.container.querySelectorAll('.animal-loader[aria-hidden=true]')).toHaveLength(2)
  await vi.waitFor(()=>expect(mount).toHaveBeenCalledTimes(2))
  for (const args of mount.mock.calls) {expect(args.slice(1,4)).toEqual(['moth',true,true])}
  const delay = vi.spyOn(window,'setTimeout')
  view.rerender(<LoaderAppearance.Provider value={{...look,zoo:['moth']}}>
    <button type="button"><AnimalLoader size="icon"/> Save</button>
    <span role="status"><AnimalLoader size="inline"/> Saving</span>
  </LoaderAppearance.Provider>)
  expect(delay).not.toHaveBeenCalledWith(expect.any(Function),120)
  await vi.waitFor(()=>expect(mount).toHaveBeenCalledTimes(4))
  expect(mount.mock.calls[2]?.slice(1,4)).toEqual(['moth',false,true])
  view.unmount()
  expect(mount.mock.calls.every(args=>args[4].signal.aborted)).toBe(true)
})

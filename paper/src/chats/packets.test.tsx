import { expect, it, vi } from 'vitest'
import { createLivePackets } from '../../../electron/bb/chatLiveText'
import { LiveText } from './stream'
vi.mock('../core', () => ({mark: vi.fn()}))
it('joins cumulative packets without truncation at the surrogate boundary and replaces completed text', async () => {
  const bus = new LiveText()
  const packets = createLivePackets()
  const draw = vi.fn(() => true)
  const unmount = bus.mount(draw)
  const send = (text:string, completedSeq?:number) => packets({turnId:'t',items:[
    {fragmentId:'f',firstSeq:1,lastSeq:2,createdAt:3,text,completedSeq},
  ]},packet=>bus.push(packet))
  const text = 'a'.repeat(32_767)+'🌿'+'b'.repeat(33_000)
  send(text)
  await vi.waitFor(()=>expect(draw).toHaveBeenCalledWith(expect.objectContaining({
    items:[expect.objectContaining({text})],
  })))
  send('changed',3)
  await vi.waitFor(()=>expect(draw).toHaveBeenLastCalledWith(expect.objectContaining({
    items:[expect.objectContaining({text:'changed'})],
  })))
  unmount()
})

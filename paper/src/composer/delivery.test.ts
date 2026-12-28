import { expect, it, vi } from 'vitest'
import { draftStore, blank, insertCommand } from './drafts'
import { refItem } from './references'

vi.mock('../core', () => ({}))

it('CH-17 keeps a failed submission and a newer draft separate across editor lifetimes', () => {
  const a = draftStore('test-a')
  const first = {...blank, text:'old', refs:[refItem('material','file','File')]}
  a.edit(first)
  void a.start(first)
  a.edit({...blank,text:'fresh'})
  const back = draftStore('test-a')
  a.finish(first,false)
  expect(back.read().current.text).toBe('fresh')
  expect(back.read().recovered).toEqual([first])
  back.recover(0)
  expect(back.read().current).toEqual(first)
  expect(back.read().recovered[0]?.text).toBe('fresh')
  expect(draftStore('test-b').read().current.text).toBe('')
})
it('CH-17 applies an acknowledgement only to its own submitted version', () => {
  const a = draftStore('test-ack')
  const first = {...blank,text:'same'}
  a.edit(first)
  void a.start(first)
  a.edit({...first})
  a.finish(first,true)
  expect(a.read().current.text).toBe('same')
})
it('CH-18 preserves selected text and shifts intact references when inserting at the caret', () => {
  const item = refItem('chat','a','A')
  const initial = {...blank,text:'one @A two',tokens:[{item,start:4,label:'@A'}]}
  const {value} = insertCommand(initial,'/test',4,false)
  expect(value.text).toBe('one /test @A two')
  expect(value.tokens[0]).toEqual({item,start:10,label:'@A'})
  expect(insertCommand({...blank,text:'/te'},'/test',3,true).value.text).toBe('/test ')
})

it('CH-17 recovers a pending delivery after restart, keeping a separate, newer version and its request ID', async () => {
  const pending = {...blank,text:'older',retry:{id:'r1',payload:{input:{text:'older',mentions:[],attachments:[],quotes:[]},context:{}}}}
  const encoded = JSON.stringify({schema:1,version:7,pending,current:{...blank,text:'newer'},recovered:[]})
  const disk = vi.fn(async () => encoded)
  vi.stubGlobal('skazPaper',{draft:disk})
  try {
    const store = draftStore('restart')
    await Promise.all([store.load(),store.load()])
    expect(disk).toHaveBeenCalledOnce()
    expect(store.read().current.text).toBe('newer')
    expect(store.read().recovered).toEqual([pending])
    expect(store.read().pending).toBeUndefined()
  } finally {vi.unstubAllGlobals()}
})

it('CH-17 stores the pending request before dispatch and removes it after acknowledgement', async () => {
  const disk = vi.fn(async (_key:string, _value?: string | null) => null)
  vi.stubGlobal('skazPaper',{draft:disk})
  try {
    const store = draftStore('ack')
    await store.load()
    const question = {...blank,text:'q'}
    store.edit(question)
    await store.start(question)
    expect(disk.mock.lastCall?.[1]).toContain('"pending":{"text":"q"')
    store.finish(question,true)
    expect(disk.mock.lastCall).toEqual(['ack',null])
  } finally {vi.unstubAllGlobals()}
})

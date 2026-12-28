import {act,renderHook} from '@testing-library/react'
import {expect,it,vi} from 'vitest'
import type {Conversation} from './model'
import {useHistory} from './history'

const fetchPage=vi.hoisted(()=>vi.fn())
vi.mock('../core',()=>({useLook:()=>({motion:'calm'}),Icon:()=>null}))
vi.mock('./model',()=>({chatRequest:fetchPage,mergePages:(a:Array<unknown>,b:Array<unknown>)=>[...a,...b]}))

function snapshot(id:string):Conversation {
  return {source:'bb',kind:'snapshot',older:{anchorSeq:2,anchorId:id},archived:false,chat:{
    id:'room', title:'Scope', engine:'opencode', model:null, effort:null, created_at:'', updated_at:'',
    state:'idle', pinned:false, unread:false, recording_material_id:null, folder_ids:[], last_preview:'',
    cursor:1,messages:[{id,role:'assistant',created_at:'',engine:'opencode',model:null,seq:2,state:'done',
      failure:null,parts:[{type:'text',text:id}],input:null,saved_page_id:null}],
  }}
}

it('retires loaded history and outstanding older reads only in the changed conversation',async()=>{
  const initial=snapshot('original')
  const test=renderHook(value=>useHistory(value,false),{initialProps:initial})
  fetchPage.mockResolvedValueOnce(snapshot('previous'))
  await act(async()=>test.result.current.retry())
  const ids=()=>test.result.current.messages.map(m=>m.id)
  expect(ids()).toEqual(['previous','original'])
  let finish!:(v:Conversation)=>void
  fetchPage.mockImplementationOnce(()=>new Promise<Conversation>(resolve=>{finish=resolve}))
  act(()=>{test.result.current.retry()})
  act(()=>{window.dispatchEvent(new Event('paper:scope:elsewhere'))})
  expect(ids()).toEqual(['previous','original'])
  act(()=>{window.dispatchEvent(new Event('paper:scope:room'))})
  expect(ids()).toEqual([])
  expect(test.result.current.hasOlder).toBe(false)
  test.rerender(snapshot('rechecked'))
  await act(async()=>{finish(snapshot('stale'))})
  expect(ids()).toEqual(['rechecked'])
  expect(test.result.current.hasOlder).toBe(true)
  test.unmount()
})

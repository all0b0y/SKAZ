import {expect,it} from 'vitest'
import type {BbProductInteraction} from '../types'
import {orderWebSteps} from './webOrder'

const base:BbProductInteraction = {kind:'web_search',status:'allowed',id:'grant',title:'Search the web',
  decisions:[],undoable:false,detail:null,effect:'applied',requestId:'request'}
const query = {query:'sample',engine:'codex' as const}
const row = {recordId:base.id}
const first = {name:'skaz_web_search',note:'sample',id:'first',requestId:'request'}
const second = {...first,id:'second'}
const read = {name:'skaz_web_read',id:'read'}

it('prefers an explicit call over identical arguments and never falls back on a mismatched ID',()=>{
  const item={...base,webSearch:{...query,call_id:'second'}}
  expect(orderWebSteps([first,second,read,row],[item])).toEqual([first,row,second,read])
  expect(orderWebSteps([first,read,row],[item])).toEqual([first,read,row])
})

it('keeps calls from a different request or origin and non-SKAZ searches out of the match',()=>{
  const list=[{...first,originChatId:'parent'},{...first,requestId:'other'},{...first,name:'web-search'},read,row]
  expect(orderWebSteps(list,[{...base,webSearch:query}])).toEqual(list)
})

it('uses a unique legacy query with a site prefix without changing read or native search order',()=>{
  const native={...first,name:'web-search'}
  const item={...base,webSearch:{...query,browser:true,query:'[example.invalid] sample'}}
  expect(orderWebSteps([native,first,read,row],[item])).toEqual([native,row,first,read])
  expect(orderWebSteps([native,first,second,read,row],[item])).toEqual([native,first,second,read,row])
})

it('keeps denied or cancelled operations independent of a parallel call and of later reads',()=>{
  const a={...first,startedAt:12_500,completedAt:14_920}
  const b={...second,startedAt:12_900,completedAt:16_000}
  const item={...base,status:'denied' as const,webSearch:{...query,requestedAt:13_000,decidedAt:15_000}}
  expect(orderWebSteps([a,b,read,row],[item])).toEqual([a,row,b,read])
  const ambiguous={...item,status:'cancelled' as const,webSearch:{...item.webSearch,decidedAt:14_000}}
  expect(orderWebSteps([a,b,read,row],[ambiguous])).toEqual([a,b,read,row])
})

it('ignores pending choices and separates the research index from a browser search',()=>{
  const research = {...second,name:'skaz_science_search'}
  const item = {...base,webSearch:{...query,science:true}}
  expect(orderWebSteps([first,research,read,row],[{...item,status:'pending'}])).toEqual([first,research,read,row])
  expect(orderWebSteps([first,research,read,row],[item])).toEqual([first,row,research,read])
})

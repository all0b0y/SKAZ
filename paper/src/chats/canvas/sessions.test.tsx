import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import Rich from '../../shared/rich'
import type { BbChatMessage, KbCanvasBlock, KbAnswerBlockPart, KbCanvasSlider } from '../../types'
import { Answer } from '../answer'
import { copyTextOfAnswers } from '../model'
import { AnswerBlock } from '../blocks'
import { LiveText, StreamingText, liveActivityPhase } from '../stream'
import { LiveCanvas, ReadyCanvas } from '.'
import { CanvasTurn, exportedCanvasText, forgetCanvas, visibleCanvasText } from './state'
import { savedCanvasChanges } from './preferences'
import { restoreCanvasViews } from './export'

vi.hoisted(() => {vi.stubGlobal('matchMedia', () => ({matches:false,addEventListener() {},removeEventListener() {}}))})
vi.mock('../../shared/markdown', async load => ({ ...await load<{prepareMarkdown: () => void}>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode>; inline?: boolean }) => <Rich {...props} inline={props.inline ?? false} /> }))

const slider = {id:'sl',component:'Slider',label:'Gain',min:1,max:10,value:{'@path':'/k'},unit:'dB'} satisfies KbCanvasBlock['components'][number]
const stat = {id:'st',component:'Stat',label:'Gain value',value:{'@call':'format',args:{template:'{k}x'}}} satisfies KbCanvasBlock['components'][number]
const chart = {id:'chart',component:'Chart',variant:'plot',unit:'m',xRange:[0,1],series:[{name:'Rise',expr:'k*x'},{name:'Fall',expr:'-k*x'}]} satisfies KbCanvasBlock['components'][number]
const tabs = {id:'tabs',component:'Tabs',tabs:[{title:'First',child:'before'},{title:'Second',child:'after'}]} satisfies KbCanvasBlock['components'][number]
const table = {id:'after',component:'Table',columns:['Measurements'],rows:[[2],[1],[null]]} satisfies KbCanvasBlock['components'][number]

function model(k=2,control:KbCanvasSlider=slider) {
  const block: KbCanvasBlock = {kind:'canvas', title:null, data_model:{k}, components:[
    {id:'root',component:'Column',children:['sl','st','chart','tabs']},
    control, stat, chart, tabs, {id:'before',component:'Text',text:'Hidden paragraph'}, table,
  ]}
  const part: KbAnswerBlockPart = {id:'bk',type:'answer_block',kind:'canvas',block,sources:[],hidden:0,error:null,
    raw:null,link:null,beside:false,markdown:'Original · 2x',state:'ready'}
  const body = JSON.stringify({updateDataModel:{path:'/',value:{k}}})+'\n'+JSON.stringify({updateComponents:{components:block.components}})
  return {block,part,body}
}
const displayed = (c: HTMLElement) => c.querySelector('.cv-stat strong')?.textContent
async function change(c:HTMLElement,k:number) {
  await act(async()=>{fireEvent.change(c.querySelector('input')!,{target:{value:String(k)}})})
  expect(displayed(c)).toBe(k+'x')
}
const wrapper = (turnId:string) => function Wrapper({children}:{children:ReactNode}) {
  return <CanvasTurn turnId={turnId} chatId={turnId+'-chat'}>{children}</CanvasTurn>
}

it('CH-63 isolates simultaneous identities including versions and repeated controls',async()=>{
  const ids = [['A','answer','profile','v1',0],['B','answer','profile','v1',0],
    ['A','answer2','profile','v1',0],['A','answer','other','v1',0],
    ['A','answer','profile','v2',0],['A','answer','profile','v1',1]] as const
  const all = ids.map(([chatId,turnId,profile,version,index],i)=>render(
    <CanvasTurn chatId={chatId} turnId={turnId} profile={profile} version={version}>
      <ReadyCanvas canvasIndex={index} block={model(i?3:2).block}/>
    </CanvasTurn>))
  await change(all[0]!.container,8)
  expect(all.slice(1).map(item=>displayed(item.container))).toEqual(Array(5).fill('3x'))
})

it('keeps SKAZ component ids distinct through A2UI, bindings, tabs, and a fresh mount',async()=>{
  const chatId='canvas-ids'
  const limit='-'.repeat(64)
  const block:KbCanvasBlock={kind:'canvas',data_model:{k:0.005},title:null,components:[
    {id:'root',component:'Column',children:['first-card','1','_2d','-','_','2nd','_32nd']},
    {id:'first-card',component:'Card',child:'one.row'},
    {id:'one.row',component:'Row',children:['control:1','stat-small']},
    {...slider,id:'control:1',min:0,max:0.01,unit:null},
    {...stat,id:'stat-small'},
    {id:'1',component:'Tabs',tabs:[{title:'More',child:'page-1'},{title:'Last',child:limit}]},
    {id:'page-1',component:'Text',text:'First panel'},
    {id:limit,component:'Text',text:'Last panel'},
    ...['_2d','-','_','2nd','_32nd'].map(id=>({id,component:'Text' as const,text:'Value '+id+'!'})),
  ]}
  const open=()=>render(<CanvasTurn chatId={chatId} turnId="ids"><ReadyCanvas block={block}/></CanvasTurn>)
  const first=open()
  expect(first.container.querySelector('input')?.value).toBe('0.005')
  expect(first.container.querySelector('.cv-slider')?.getAttribute('data-control')).toBe('control:1')
  for(const id of ['_2d','-','_','2nd','_32nd']) {expect(first.container.textContent).toContain('Value '+id+'!')}
  expect(first.container.textContent).toContain('First panel')
  await change(first.container,0.008)
  fireEvent.click(screen.getByRole('tab',{name:'Last'}))
  first.unmount()
  const second=open()
  expect(displayed(second.container)).toBe('0.008x')
  expect(second.container.textContent).toContain('Last panel')
  second.unmount()
  forgetCanvas(chatId)
})

function sharedTurn(value:number, inputSeq?:number):BbChatMessage {
  const seq=(inputSeq ?? 1)+1
  return {
    id:inputSeq===undefined ? 'bb-turn:same' : 'bb-input:'+inputSeq+':same',role:'assistant',state:'done',
    seq,created_at:'',engine:'codex',model:null,failure:null,input:null,saved_page_id:null,parts:[model(value).part],
    bbAssistant:{turnId:'same',inputSeq,fragments:[{id:'row-'+seq,sourceSeqStart:seq,sourceSeqEnd:seq,partStart:0,partEnd:1}]},
  }
}

it('keeps two Send now canvases separate through Copy and export from an older segment',async()=>{
  const chatId='send-now-history'
  const a=sharedTurn(2), b=sharedTurn(3,25)
  const show=(message:BbChatMessage)=>render(<CanvasTurn chatId={chatId} turnId="same">
    <Answer message={message} chatId={chatId} writable/>
  </CanvasTurn>)
  const first=show(a)
  await change(first.container,8)
  const second=show(b)
  expect(displayed(second.container)).toBe('3x')
  await change(second.container,6)
  expect(displayed(first.container)).toBe('8x')
  const views=exportedCanvasText(chatId)
  expect(views.map(view=>[view.turnId,view.index])).toEqual([['same',0],[b.id,0]])
  const history=[a,b].map(message=>({...message,bbOriginChatId:chatId,bbNativeId:message.id,id:'history-'+message.seq}))
  expect(copyTextOfAnswers(history,'leaf')).toBe(views.map(view=>view.text).join('\n\n'))
  expect(views[0]?.text).toContain('8x')
  expect(views[1]?.text).toContain('6x')
  first.unmount()
  second.unmount()
  const saved=savedCanvasChanges(chatId)
  expect(saved.size).toBe(2)
  forgetCanvas(chatId)
  for (const [key,value] of saved) {localStorage.setItem(key,value)}
  await act(async()=>{
    const allowed=[{chatId,turnId:'same'},{chatId,turnId:b.id}]
    expect(restoreCanvasViews('leaf',history,saved,allowed)).toEqual(views.map(view=>({...view,chatId})))
  })
  forgetCanvas(chatId)
})

function liveCanvasItem(value:number,firstSeq:number) {
  return {fragmentId:'row-'+firstSeq,firstSeq,lastSeq:firstSeq+10,createdAt:firstSeq,
    text:'```skaz-canvas\n'+model(value).body+'\n```'}
}

it.each([true,false])('isolates a live Send now canvas before its snapshot with a cumulative packet (%s)',async cumulative=>{
  const chatId='send-now-stream'
  const a=sharedTurn(2), b=sharedTurn(3,25)
  const first=render(<CanvasTurn chatId={chatId} turnId="same"><Answer message={a} chatId={chatId} writable/></CanvasTurn>)
  await change(first.container,8)
  const bus=new LiveText()
  const second=render(<CanvasTurn chatId={chatId} turnId="question">
    <StreamingText bus={bus} stopped={false} questionSeq={cumulative ? 25 : 26} inputSeq={cumulative ? undefined : 25}/>
  </CanvasTurn>)
  await act(async()=>{
    bus.push({turnId:'same',items:[liveCanvasItem(2,2)]})
    await new Promise(resolve=>{requestAnimationFrame(resolve)})
  })
  expect(second.container.querySelector('input')).toBeNull()
  bus.push({turnId:'same',items:cumulative ? [liveCanvasItem(2,2),liveCanvasItem(3,26)] : [liveCanvasItem(3,26)]})
  await waitFor(()=>expect(second.container.querySelectorAll('input')).toHaveLength(1))
  expect(displayed(second.container)).toBe('3x')
  await change(second.container,6)
  second.rerender(<CanvasTurn chatId={chatId} turnId="same">
    <StreamingText bus={bus} stopped={false} answer={b} questionSeq={25}/>
  </CanvasTurn>)
  expect(displayed(second.container)).toBe('6x')
  second.rerender(<CanvasTurn chatId={chatId} turnId="same"><Answer message={b} chatId={chatId} writable/></CanvasTurn>)
  expect(displayed(second.container)).toBe('6x')
  expect(visibleCanvasText(chatId,a,0,'')).toContain('8x')
  first.unmount()
  second.unmount()
  forgetCanvas(chatId)
})

it('CH-66 recovers the same view from a closed ancestor after a restart without storing content',async()=>{
  const {block,part}=model()
  const chatId='hidden-parent', turnId='answer'
  const r=render(<CanvasTurn chatId={chatId} turnId={turnId}><ReadyCanvas block={block}/></CanvasTurn>)
  await change(r.container,8)
  fireEvent.click(screen.getByRole('tab',{name:'Second'}))
  fireEvent.click(screen.getByRole('button',{name:'Fall'}))
  const expected=exportedCanvasText(chatId)
  expect(expected[0]?.text).toContain('8x')
  expect(expected[0]?.text).toContain('Second')
  expect(expected[0]?.text).not.toContain('Fall')
  r.unmount()
  const saved=savedCanvasChanges(chatId)
  expect(saved.size).toBe(1)
  expect([...saved.values()].join('')).not.toMatch(/Second|Gain|Fall|hidden-parent/u)
  forgetCanvas(chatId)
  for(const [key,value] of saved) {localStorage.setItem(key,value)}
  expect(exportedCanvasText(chatId)).toEqual([])
  const original:BbChatMessage={id:turnId,role:'assistant',created_at:'',state:'done',engine:'codex',model:null,
    seq:1,parts:[part],bbOriginChatId:chatId,failure:null,saved_page_id:null,input:null}
  const before=document.body.childElementCount
  await act(async()=>{
    expect(restoreCanvasViews('leaf',[original],saved,[{chatId,turnId}])).toEqual([{...expected[0],chatId}])
    expect(restoreCanvasViews('leaf',[original],saved,[{chatId:'other',turnId}])).toEqual([])
    expect(restoreCanvasViews('leaf',[{...original,state:'cancelled'}],saved,[{chatId,turnId}])).toEqual([])
    // A broken first canvas still occupies its slot. Its saved edits cannot move to its neighbour.
    const broken:KbAnswerBlockPart={...part,id:'bad',state:'broken',block:null,error:'Invalid data'}
    expect(restoreCanvasViews('leaf',[{...original,parts:[broken,part]}],saved,[{chatId,turnId}])).toEqual([])
  })
  expect(document.body.childElementCount).toBe(before)
  expect(exportedCanvasText(chatId)).toEqual([])
  expect(savedCanvasChanges(chatId)).toEqual(saved)
  forgetCanvas(chatId)
})

it('CH-64 transfers changes, graph, keyboard focus and view state in one commit',async()=>{
  const {body,block}=model()
  const r=render(<LiveCanvas body={body} closed={false}/>,{wrapper:wrapper('switch')})
  const path=()=>r.container.querySelector('.cv-ln path.l')?.getAttribute('d')
  const original=path()
  fireEvent.click(screen.getByRole('button',{name:'Fall'}))
  fireEvent.click(screen.getByRole('tab',{name:'Second'}))
  fireEvent.click(screen.getByRole('button',{name:'Measurements'}))
  r.container.querySelector('.b54-tw')!.scrollLeft=17
  r.container.querySelector('input')!.focus()
  await change(r.container,8)
  const changed=path()
  expect(changed).not.toBe(original)
  expect(document.activeElement).toBe(r.container.querySelector('input'))
  r.rerender(<ReadyCanvas block={block}/>)
  expect(displayed(r.container)).toBe('8x')
  await Promise.resolve() // A2UI mounts the controls from its layout effect, before paint.
  expect(document.activeElement).toBe(r.container.querySelector('input'))
  expect(path()).toBe(changed)
  expect(r.container.querySelector('tbody td')?.textContent).toBe('1')
  expect(r.container.querySelector('.b54-tw')!.scrollLeft).toBe(17)
  expect(screen.getByRole('button',{name:'Fall'}).getAttribute('aria-pressed')).toBe('false')
  r.rerender(<ReadyCanvas block={model(4,{...slider,unit:'mm'}).block}/>)
  expect(displayed(r.container)).toBe('4x')
})

it('CH-64 accepts the checked value in the absence of user edits',()=>{
  const r=render(<LiveCanvas body={model().body} closed/>,{wrapper:wrapper('no-edit')})
  r.rerender(<ReadyCanvas block={model(4).block}/>)
  expect(displayed(r.container)).toBe('4x')
})

const reopen = (id:string)=>()=>render(<ReadyCanvas block={model().block}/>,{wrapper:wrapper(id)})
it('CH-65 resets an edited value immediately across successive reopenings',async()=>{
  const open=reopen('reset')
  const first=open()
  await change(first.container,8)
  first.unmount()
  await Promise.resolve()
  const second=open()
  expect(displayed(second.container)).toBe('8x')
  await change(second.container,2)
  second.unmount()
  for(let i=0;i<2;i++) {
    const next=open()
    expect(displayed(next.container)).toBe('2x')
    next.unmount()
  }
  expect(exportedCanvasText('reset-chat')).toEqual([])
})

it('CH-63/65 reloads only numeric preferences and clears both stores on deletion',async()=>{
  const chat='persist-chat'
  const open=reopen('persist')
  const first=open()
  await change(first.container,8)
  fireEvent.click(screen.getByRole('tab',{name:'Second'}))
  fireEvent.click(screen.getByRole('button',{name:'Fall'}))
  first.unmount()
  const durable=Object.entries(localStorage).filter(([k])=>k.startsWith('paper.canvas.v1.'))
  expect(durable.length).toBeGreaterThan(0)
  expect(JSON.stringify(durable)).not.toMatch(/persist|Gain|Second|Hidden paragraph|Fall|k\*x|Measurements/u)
  // Simulate a new renderer by retaining the storage contents only.
  forgetCanvas(chat)
  for(const [k,v] of durable) {localStorage.setItem(k,v)}
  const second=open()
  expect(displayed(second.container)).toBe('8x')
  expect(screen.getByRole('tab',{name:'Second'}).getAttribute('aria-selected')).toBe('true')
  expect(screen.getByRole('button',{name:'Fall'}).getAttribute('aria-pressed')).toBe('false')
  await change(second.container,2)
  second.unmount()
  const afterReset=Object.entries(localStorage).filter(([k])=>k.startsWith('paper.canvas.v1.'))
  forgetCanvas(chat)
  for(const [k,v] of afterReset) {localStorage.setItem(k,v)}
  const third=open()
  expect(displayed(third.container)).toBe('2x')
  await change(third.container,9)
  third.unmount()
  forgetCanvas(chat)
  expect(displayed(open().container)).toBe('2x')
  expect(screen.getByRole('tab',{name:'First'}).getAttribute('aria-selected')).toBe('true')
})

const phase=(text:string)=>liveActivityPhase({turnId:'t',items:[{firstSeq:1,lastSeq:1,fragmentId:'f',createdAt:1,text}]})
it('CH-78 describes actual work and leaves a quoted fence inert',()=>{
  expect(phase('````markdown\n```skaz-canvas\n{')).toBe('writing')
  expect(phase('1. ````skaz-canvas\n{}\n```')).toBe('canvas')
  expect(phase('1. ````skaz-canvas\n{}\n````')).toBe('writing')
})

it('CH-66/70 copies, quotes and exports the selected tab, parameters and visible series without changing the original',async()=>{
  const {part}=model()
  const r=render(<AnswerBlock part={part} chatId="share-chat" refs={()=>null}/>,{wrapper:wrapper('share')})
  const copyText=vi.fn(async(_text:string)=>{})
  const quote=vi.fn((e:WindowEventMap['paper:attach'])=>{e.preventDefault();return e.detail.quote})
  vi.stubGlobal('skazPaper',{copyText})
  window.addEventListener('paper:attach',quote)
  try {
    fireEvent.click(screen.getByRole('tab',{name:'Second'}))
    fireEvent.click(screen.getByRole('button',{name:'Fall'}))
    await change(r.container,8)
    await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'Copy'}))})
    fireEvent.click(screen.getByRole('button',{name:'Ask about this'}))
    const copy=copyText.mock.calls[0]![0]
    for(const text of ['8x','dB','Rise','k*x','[0, 1]','m','Second']) {expect(copy).toContain(text)}
    expect(copy).not.toMatch(/2x|Hidden paragraph|Fall/u)
    expect(quote.mock.results[0]?.value).toContain(copy)
    expect(part.markdown).toBe('Original · 2x')
    expect(visibleCanvasText('share-chat',{id:'share'},0,'original')).toBe(copy)
    r.unmount()
    expect(exportedCanvasText('share-chat')).toEqual([{turnId:'share',index:0,text:copy}])
  } finally {
    vi.unstubAllGlobals()
    window.removeEventListener('paper:attach',quote)
  }
})

it.each(['cancelled','failed','interrupted','active','stopped'] as const)('CH-67 restores a %s snapshot, preserving its neighbour and addressing only the incomplete canvas',async state=>{
  const {body}=model()
  const fence='```skaz-canvas\n'
  const text='Intro\n'+fence+body+'\n```\nBetween\n'+fence+body+'\n{"updateComponents":'
  const answer:BbChatMessage={id:state,state:state==='active'||state==='stopped' ? 'streaming' : state,role:'assistant',
    parts:[{type:'text',text}],seq:1,created_at:'',engine:'codex',model:null,failure:null,input:null,saved_page_id:null}
  const r=render(<CanvasTurn chatId="address" language="ru" turnId={state}>
    {state==='active' || state==='stopped'
      ? <StreamingText bus={new LiveText()} stopped={state==='stopped'} answer={answer} chatId="address"/>
      : <Answer message={answer} writable chatId="address"/>}
  </CanvasTurn>)
  expect(r.container.textContent).not.toMatch(/updateComponents|updateDataModel|skaz-canvas/u)
  expect(r.container.querySelectorAll('input')).toHaveLength(2)
  await change(r.container,8)
  if(state==='active') {
    expect(r.container.querySelector('[aria-busy=true]')).not.toBeNull()
    return
  }
  const quote=vi.fn((e:WindowEventMap['paper:attach'])=>{e.preventDefault();return e.detail})
  window.addEventListener('paper:attach',quote,{once:true})
  fireEvent.click(screen.getByRole('button',{name:'Попросить исправить'}))
  expect(quote.mock.results[0]?.value).toMatchObject({chatId:'address',quote:expect.stringContaining('#2 ('+state+')')})
  expect(displayed(r.container)).toBe('8x')
})

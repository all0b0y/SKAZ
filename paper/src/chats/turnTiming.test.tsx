import {act,render} from '@testing-library/react'
import {useRef} from 'react'
import type {ReactNode} from 'react'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {mark} from '../shared/metrics'
import {AnimalLoader} from '../shared/AnimalLoader'
import {beginTurnTiming, useAnswerTiming} from './turnTiming'
import type {BbChatMessage} from '../types'

vi.mock('../shared/metrics',()=>({mark:vi.fn()}))
const action = 100_000
const answer:BbChatMessage = {id:'answer',seq:2,role:'assistant',input:null,parts:[],created_at:'',engine:'codex',
  model:null,failure:null,saved_page_id:null,state:'done',bbAssistant:{turnId:'turn',requestId:'request',fragments:[],
    startedAt:action+7360,completedAt:action+9900}}
function View({message=answer,chat='chat',stream=false,text='Final answer'}:{
  message?:BbChatMessage;chat?:string;stream?:boolean;text?:ReactNode
}) {
  const root=useRef<HTMLDivElement>(null)
  useAnswerTiming(root,chat,message?.bbAssistant?.turnId,message,stream)
  return <div ref={root}>{text}</div>
}
function frame(){act(()=>{vi.advanceTimersToNextFrame()})}
function hidden(value:boolean){
  document.documentElement.dataset.hidden=String(value)
  document.dispatchEvent(new Event('paper-visibility'))
}
beforeEach(()=>{
  vi.useFakeTimers({now:action})
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue(new DOMRect(20,20,200,24))
})
afterEach(()=>{
  window.dispatchEvent(new CustomEvent('paper:library-changed'))
  hidden(false)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it('measures a visible frame after the commit, joins a queued turn by request and keeps content and IDs private',()=>{
  beginTurnTiming('chat','request',action).accept('chat',true)
  vi.setSystemTime(action+8000)
  const early=render(<View stream text="First words"/>)
  frame();frame()
  const firstMs=Date.now()-action
  expect(mark).toHaveBeenCalledExactlyOnceWith('P34.codex',firstMs)
  early.unmount()
  vi.setSystemTime(action+10_000)
  const final=render(<View/>)
  frame()
  expect(mark).not.toHaveBeenCalledWith('P36.codex',expect.anything(),expect.anything())
  frame()
  expect(mark).toHaveBeenCalledWith('P34.codex',firstMs)
  expect(mark).toHaveBeenCalledWith('P36.codex',Date.now()-action,{startMs:7360,firstMs,doneMs:9900,queued:true})
  final.unmount()
  render(<View/>)
  frame();frame()
  expect(mark).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(vi.mocked(mark).mock.calls)).not.toMatch(/turn|request|chat|answer|words/i)
})

it('does not finish a stream with another native turn carrying the same receipt',()=>{
  beginTurnTiming('chat','request',action).accept('chat',false)
  vi.setSystemTime(action+8000)
  const live=render(<View stream/>)
  frame();frame();live.unmount()
  vi.setSystemTime(action+10_000)
  const wrong=render(<View message={{...answer,bbAssistant:{...answer.bbAssistant!,turnId:'other'}}}/>)
  frame();frame();wrong.unmount()
  expect(mark).toHaveBeenCalledTimes(1)
  render(<View/>);frame();frame()
  expect(mark).toHaveBeenCalledWith('P36.codex',Date.now()-action,expect.objectContaining({queued:false}))
})

it('requires visible content on the second frame and a successful delivery',async()=>{
  const delivery=beginTurnTiming('chat','request',action)
  vi.setSystemTime(action+10_000)
  const view=render(<View/>)
  frame()
  await act(async()=>{view.rerender(<View text="..."/>)})
  frame()
  delivery.accept('chat',false)
  expect(mark).not.toHaveBeenCalled()
  await act(async()=>{view.rerender(<View/>)})
  frame();frame()
  expect(mark).toHaveBeenCalledTimes(2)
})

it('waits for visibility, cancels detached frames, and does not time an empty placeholder',async()=>{
  beginTurnTiming(undefined,'request',action).accept('chat',false)
  vi.setSystemTime(action+10_000)
  const first=render(<View/>)
  frame();first.unmount();frame()
  hidden(true)
  const view=render(<View text=""/>)
  frame();frame()
  hidden(false)
  frame();frame()
  expect(mark).not.toHaveBeenCalled()
  await act(async()=>{view.rerender(<View/>)})
  frame();hidden(true);frame()
  expect(mark).not.toHaveBeenCalled()
  hidden(false);frame();frame()
  const ms=Date.now()-action
  expect(mark).toHaveBeenCalledWith('P36.codex',ms,{startMs:7360,firstMs:ms,doneMs:9900,queued:false})
})

it('does not mistake the decorative loader canvas for a rendered visual answer',async()=>{
  beginTurnTiming('chat','request',action).accept('chat',false)
  vi.setSystemTime(action+10_000)
  const view=render(<View text={<AnimalLoader size="inline"/>}/>)
  frame();frame()
  expect(mark).not.toHaveBeenCalled()
  await act(async()=>{view.rerender(<View text={<canvas/>}/>)})
  frame();frame()
  expect(mark).toHaveBeenCalledExactlyOnceWith('P36.codex',Date.now()-action,expect.anything())
})

it('never borrows a neighbouring, inherited, partial, stopped or unacknowledged answer',()=>{
  const delivery=beginTurnTiming('chat','request',action)
  vi.setSystemTime(action+10_000)
  const early=render(<View chat="other"/>)
  frame();frame();early.unmount()
  for (const message of [{...answer,bbAssistant:{...answer.bbAssistant!,requestId:'other'}},
    {...answer,bbOriginChatId:'parent'},{...answer,bbAssistant:{...answer.bbAssistant!,beforePartial:true}},
    {...answer,bbAssistant:{...answer.bbAssistant!,completedAt:undefined}},{...answer,state:'interrupted' as const}]) {
    const prior=render(<View message={message}/>)
    frame();frame();prior.unmount()
  }
  delivery.accept('chat',false)
  expect(mark).not.toHaveBeenCalled()
  window.dispatchEvent(new CustomEvent('paper:library-changed'))
  render(<View/>)
  frame();frame()
  expect(mark).not.toHaveBeenCalled()
})

it('keeps separate clocks for two messages when the second answer completes first',()=>{
  beginTurnTiming('chat','request',action).accept('chat',false)
  beginTurnTiming('chat','second',action+300).accept('chat',true)
  vi.setSystemTime(action+10_000)
  const early=render(<View message={{...answer,bbAssistant:{...answer.bbAssistant!,requestId:'second',turnId:'second-turn'}}}/>)
  frame();frame()
  const second=Date.now()-action-300
  early.unmount()
  vi.setSystemTime(action+12_000)
  render(<View/>);frame();frame()
  expect(mark).toHaveBeenCalledWith('P36.codex',second,{startMs:7060,firstMs:second,doneMs:9600,queued:true})
  expect(mark).toHaveBeenCalledWith('P36.codex',Date.now()-action,expect.objectContaining({queued:false,startMs:7360}))
})

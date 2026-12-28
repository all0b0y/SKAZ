import { expect, it, vi } from 'vitest'
import type { BbChatMessage, KbStudyPart } from '../types'
import { asTurns, copyTextOfQuestion, mergePages } from './model'
import { productsByTurn } from './undo'

vi.mock('../core', () => ({}))

function question(id: string, seq: number, bbRequestId?: string): BbChatMessage {
  return { id, seq, bbRequestId, role:'user', state:'done', created_at:'2026-12-20', engine:'codex',
    model:null, parts:[], saved_page_id:null, failure:null, input:{text:id,mentions:[],quotes:[],attachments:[]} }
}
function answer(id: string, seq: number, requestId?: string, bbReplyTo?: string): BbChatMessage {
  return {...question(id,seq),role:'assistant',input:null,bbReplyTo,parts:[{type:'text',text:id}],
    bbAssistant:{turnId:id,requestId,fragments:[{id,sourceSeqStart:seq,sourceSeqEnd:seq,partStart:0,partEnd:1}]}}
}

it('matches interleaved answers and their operations to the original question, including a late question', () => {
  const first = question('q1',1,'r1'), second = question('q2',2,'r2')
  const one = answer('a1',3,'r1'), two = answer('a2',4,'r2','q2')
  for (const batch of [[first,second,one,two],[first,one,two,second],[first,second,two,one]]) {
    const turns = asTurns(batch)
    expect(turns.map(t => [t.id, t.answers.map(a => a.id)])).toEqual([['q1',['a1']],['q2',['a2']]])
    const actions = productsByTurn(turns,[{id:'x',requestId:'r1',kind:'mcp_call',status:'allowed',title:'Lookup',
      decisions:[],detail:null,effect:null,undoable:false}])
    expect([...actions.keys()]).toEqual(['q1'])
  }
})

it('keeps an explicit parent when the receipt is missing and never falls back across segments or unknown ids', () => {
  const old = {...question('historical',1,'same'),bbOriginChatId:'old'}
  const earlier = {...answer('old-answer',2,'same'),bbOriginChatId:'old'}
  const here = question('current',3,'same')
  const local = answer('local',4,undefined,'current')
  const missing = answer('unknown',5,'elsewhere')
  const badLink = answer('other',6,'same','historical')
  const turns = asTurns([old,here,earlier,local,missing,badLink])
  expect(turns.map(t => [t.question?.id,t.answers.map(a => a.id)])).toEqual([
    ['historical',['old-answer']],['current',['local']],[undefined,['unknown']],[undefined,['other']],
  ])
})

it('keeps legacy unlinked answers together and preserves the question boundary when a new provider takes over', () => {
  const first = {...question('old',1),bbOriginChatId:'prior'}
  const second = {...answer('older',2),bbOriginChatId:'prior'}
  const turns = asTurns([first,second,answer('newer',3),question('q',4),answer('a',5),answer('b',6)])
  expect(turns.map(t => t.answers.map(a => a.id))).toEqual([['older'],['newer'],['a','b']])
})

it('merges a repeated Study note outside fragment ranges once, retaining the original turn metadata', () => {
  const study: KbStudyPart = {
    type:'study',id:'deck',title:'Practice',kind:'deck',engine:null,origin:'agent',mode:'all',place:'chat',
    position:0,side:'question',total:0,cards:[],questions:[],groups:{new:0,learning:0,known:0,hard:0},
    held_back:0,save:{status:'none',path:'',page_id:null},result:null,chat_id:'chat',message_id:'answer',
  }
  const message = answer('answer',2,'receipt','question')
  message.parts.push(study)
  const plan = {turnId:'answer',sourceSeq:1,agent:'codex' as const,steps:[],updated_at:1}
  message.bbAssistant!.plan = plan
  const [merged] = mergePages([message],[message])
  expect(merged?.parts).toEqual(message.parts)
  expect(merged).toMatchObject({bbReplyTo:'question',bbAssistant:{plan,requestId:'receipt'}})
})

it('uses verified file names in attachment order and ignores incomplete question data', () => {
  const input = {...question('q',1,'r'),input:{text:'',mentions:[],quotes:[],attachments:['first','second']},
    bbFiles:[{id:'second',name:'B.txt'},{id:'unused',name:'other.txt'},{id:'first',name:'A.txt'}]}
  expect(copyTextOfQuestion(input)).toBe('Attachment · A.txt\nAttachment · B.txt')
  const unavailable = {...input,bbInputUnavailable:true,input:null,parts:[],bbFiles:[]}
  expect(copyTextOfQuestion(unavailable)).toBe('')
})

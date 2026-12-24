import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { approvalAnchors, needsAnswer, Requests } from './decisions'
import type { Decisions } from './decisions'
import type { BbChatMessage, BbResolvedApproval } from '../types'
import { capability } from './model'
import { toast } from '../core'

vi.mock('./model', () => ({ capability: vi.fn() }))
vi.mock('../core', async () => {
  const { default: Rich } = await import('../shared/rich')
  return { Icon: () => null, invalidate: vi.fn(), mark: vi.fn(), toast: vi.fn(), report: vi.fn(), Markdown: ({text}: {text:string}) => <Rich text={text} inline={false}/> }
})
Object.assign(globalThis, { ResizeObserver: class { observe() { /* no layout here */ } disconnect() { /* no layout here */ } } })
afterEach(() => vi.resetAllMocks())

function reply(id:string, callId:string, start:number, origin?:string, inputSeq?:number):BbChatMessage {
  const seq = start - (origin ? 2 ** 36 : 0)
  return {id,seq,role:'assistant',state:'done',created_at:'',engine:'opencode',model:null,failure:null,
    saved_page_id:null,input:null,bbOriginChatId:origin,parts:[],
    bbAssistant:{turnId:'t',inputSeq,fragments:[{id:'row-'+id,partStart:0,partEnd:1,callId,
      sourceSeqStart:seq,sourceSeqEnd:seq+4}]}}
}

it('CH-09 anchors native approvals by segment and call across a Send now split', () => {
  const part:BbResolvedApproval['part']={kind:'approval',subject:'tool_use',detail:'read',reason:null,decisions:[],
    messageId:'bb-turn:t',id:'grant',itemId:'shared',resolvedSeq:18,resolvedAt:36_000}
  const first=reply('bb-turn:t','shared',15)
  const second=reply('bb-input:20:t','shared',31,undefined,20)
  const find=approvalAnchors([first,second,reply('history-1','shared',15,'past'),reply('history-2','shared',31,'past',20)])
  expect(find(part)).toMatchObject({messageId:first.id,resolvedSeq:18})
  expect(find({...part,resolvedSeq:33})).toMatchObject({messageId:second.id,resolvedSeq:33})
  expect(find({...part,resolvedSeq:33},'past')).toMatchObject({messageId:'history-2',resolvedSeq:33-2**36})
  expect(find({...part,resolvedSeq:25}).messageId).toBeNull()
  expect(find({...part,resolvedSeq:undefined}).messageId).toBeNull()
  expect(find({...part,itemId:null}).messageId).toBeNull()
  expect(find({...part,itemId:'other'}).messageId).toBeNull()
  expect(find(part,'another').messageId).toBeNull()
  expect(approvalAnchors([second])(part).messageId).toBeNull()
  expect(approvalAnchors([first])({...part,itemId:null}).messageId).toBe(first.id)
  const unique=approvalAnchors([first,reply(second.id,'distinct',31,undefined,20)])
  expect(unique({...part,itemId:'distinct',resolvedSeq:undefined}).messageId).toBe(second.id)
  expect(part.messageId).toBe('bb-turn:t')
})

function open(count: number, late = false) {
  const send = vi.fn().mockResolvedValue(undefined)
  const onDecision = vi.fn()
  const options = Array.from({length:count}, (_, i) => ({value:String(i), label:'Choice ' + i}))
  const source = {id:'one', prompt:'Which choice?', required:true, multiSelect:false,
    allowFreeText:true, options, futureField:'extra'}
  const decisions: Decisions = count > 4 ? {
    product: [], resolved: [],
    native: [{id:'one',kind:'question',messageId:null,itemId:null,questions:[source]}],
  } : {
    native: [], resolved: [],
    product: [{id:'one', kind:'question', status:'pending', questions:[source], title:source.prompt,
      detail:null, decisions:[], undoable:false, effect:null, late, answer:null}],
  }
  expect(needsAnswer(decisions)).toBe(!late)
  render(<Requests chatId="chat" decisions={decisions} agent="Codex" onDecision={onDecision} sendMessage={send}/>)
  return {send, onDecision}
}

it.each([2,4,6])('a waiting question renders q53 with %i choices and a future field', async count => {
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  open(count)
  expect(screen.getByText('Codex is waiting for your answer').closest('.q53')).toBeTruthy()
  const choices = screen.getAllByRole('button', {name:/Choice/})
  expect(choices).toHaveLength(count)
  fireEvent.click(choices.at(-1)!)
  await waitFor(() => expect(capability).toHaveBeenCalledWith(count > 4 ? {
    op:'interactions.answer', chatId:'chat', interactionId:'one', answers:[{questionId:'one',selected:['5']}],
  } : {
    op:'product.answer', chatId:'chat', interactionId:'one', optionIndex:count-1,
  }))
  await waitFor(() => expect(screen.queryByText('Which choice?')).toBeNull())
})

it('keeps an expired question actionable and sends one ordinary follow-up', async () => {
  const text = 'Answer to the question: Different'
  vi.mocked(capability).mockResolvedValue({kind:'message',text})
  const {send, onDecision} = open(2,true)
  expect(screen.queryByText(/is waiting/)).toBeNull()
  const input = screen.getByRole('textbox', {name:'Other answer'})
  fireEvent.change(input,{target:{value:' Different '}})
  fireEvent.submit(input.closest('form')!)
  await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(text))
  expect(capability).toHaveBeenCalledWith({op:'product.answer',chatId:'chat',interactionId:'one',text:'Different'})
  expect(onDecision).not.toHaveBeenCalled()
})

it('shows the original prompt with a free text field when no choices survive normalization', async () => {
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  open(0)
  const field=screen.getByRole('textbox',{name:'Other answer'})
  expect(screen.getByText('Which choice?')).toBeTruthy()
  fireEvent.change(field,{target:{value:'My answer'}})
  fireEvent.submit(field.closest('form')!)
  await waitFor(() => expect(capability).toHaveBeenCalledWith({
    op:'product.answer',chatId:'chat',interactionId:'one',text:'My answer',
  }))
})

type Product = Decisions['product'][number]
function wikiCard(wiki: NonNullable<Product['wiki']>, decisions: Product['decisions'] = ['allow','allow_chat','deny']) {
  const item: Product = {id:'page', kind:'wiki_edit', status:'pending', title:'Цикл Карно', detail:'Added\nAfter\n**Raw**',
    decisions, undoable:false, effect:null, wiki}
  render(<Requests chatId="chat" decisions={{native:[],resolved:[],product:[item]}} agent="Codex" onDecision={() => undefined}/>)
  return screen.getByRole('group').textContent
}

it('says what a wiki change does: the new title, the links, the text, and its own verb', () => {
  const none = {newTitle:null, linkingPages:0, changes:[], more:0}
  const renamed = wikiCard({...none, action:'rename', newTitle:'Цикл Карно и предел КПД', linkingPages:3})
  expect(renamed).toContain('Rename the page “Цикл Карно”?')
  expect(renamed).toContain('Цикл Карно и предел КПД')
  expect(renamed).toContain('3 pages link here. Links will use the new title.')
  expect(screen.getByRole('button', {name:/^Rename/}).dataset.decision).toBe('once')
  cleanup()
  const removed = wikiCard({...none, action:'delete', linkingPages:1, changes:[{op:'remove', before:'Предел КПД.', after:null}]}, ['allow','deny'])
  expect(removed).toContain('Delete the page “Цикл Карно”?')
  expect(removed).toContain('1 page links here. Those links will become plain text. You can undo this.')
  expect(screen.getAllByRole('button').map(b => b.dataset.decision)).toEqual(['once','deny'])
  cleanup()
  const added = wikiCard({...none, action:'create', changes:[{op:'add', before:null, after:'Предел **КПД**.'}]})
  expect(added).toContain('Предел КПД.')
  expect(added).not.toMatch(/Added|After|\*/)
})

function pending(id: string): Product {
  return {id, kind:'mcp_call', title:'Check '+id, status:'pending', detail:'{}', decisions:['allow','deny'], undoable:false, effect:null}
}
it('keeps approval local to its card across tab navigation, keyboard repeat and composition', async () => {
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  render(<><div role="tab" tabIndex={0}>A</div><Requests chatId="B" agent="Codex" onDecision={vi.fn()}
    decisions={{native:[],resolved:[],product:[pending('first'),pending('second')]}} /></>)
  expect(screen.getByRole('region',{name:'Pending requests'}).contains(screen.getAllByRole('group')[0]!)).toBe(true)
  expect(screen.getByRole('status').textContent).toContain('2 requests')
  const tab = screen.getByRole('tab')
  tab.focus()
  for (const key of ['Enter','n',' ']) { fireEvent.keyDown(tab,{key}) }
  expect(capability).not.toHaveBeenCalled()
  const allow = screen.getAllByRole('group')[1]!.querySelector<HTMLButtonElement>('button[data-decision=once]')!
  allow.focus()
  for (const flags of [{repeat:true},{isComposing:true},{metaKey:true}]) {
    expect(fireEvent.keyDown(allow,{key:'Enter', ...flags})).toBe(false)
  }
  fireEvent.keyDown(allow,{key:'т',code:'KeyN'})
  await waitFor(() => expect(capability).toHaveBeenCalledExactlyOnceWith({
    op:'product.decide', chatId:'B', interactionId:'second', decision:'deny',
  }))
})

it.each(['SKILL.md', '/private/secret/SKILL.md', undefined])('explains the read and discloses no raw fields for %s', async note => {
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  const native: Decisions['native'] = [{id:'read-id',kind:'approval',subject:'tool_use',detail:'read',note,
    messageId:'bb-turn:a',itemId:'i',reason:'secret reason',decisions:['allow_once','deny']}]
  const {container}=render(<Requests chatId="B" agent="OpenCode" onDecision={vi.fn()} decisions={{native,resolved:[],product:[]}}/>)
  const skill = note === 'SKILL.md'
  expect(screen.getByRole('group',{name:skill?'Read SKILL.md?':'Read a file?'})).toBeTruthy()
  expect(container.textContent).toContain(skill?'skill instructions':'file once')
  expect(container.textContent).not.toMatch(/Use a tool|secret|private/)
  expect(container.querySelector('.perm__query')).toBeNull()
  expect(capability).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button',{name:/^Deny/}))
  await waitFor(()=>expect(capability).toHaveBeenCalledExactlyOnceWith({
    op:'interactions.resolve',chatId:'B',interactionId:'read-id',decision:'deny',
  }))
})

it('shows the full payload and distinguishes recipients before an MCP grant', () => {
  const detail = JSON.stringify({note:'a'.repeat(8206)+'END'})
  const item:Product = {...pending('send'),detail,mcp:{operation:'Check',recipient:'http://127.0.0.1:3015/data',
    name:'Local',connectionId:'id-qa',scope:'pending',ambiguous:true}}
  const {container}=render(<Requests chatId="B" agent="Codex" onDecision={vi.fn()} decisions={{native:[],resolved:[],product:[item]}}/>)
  expect(container.querySelector('pre')?.textContent).toBe(detail)
  expect(container.textContent).toContain('id-qa')
  expect(container.textContent).toContain('share this name')
  expect(capability).not.toHaveBeenCalled()
})

it('requires a deliberate memory scope for an ambiguous request', async()=>{
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  const item:Product = {...pending('fact'),status:'pending',kind:'me_edit',memory:{kind:'fact',scope:'choose',retention:'until_deleted'}}
  render(<Requests chatId="B" agent="Codex" onDecision={vi.fn()} decisions={{native:[],resolved:[],product:[item]}}/>)
  const allow=screen.getByRole('button',{name:'Allow once'})
  expect(allow.hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('radio',{name:'Only this chat'}))
  fireEvent.click(allow)
  await waitFor(()=>expect(capability).toHaveBeenCalledExactlyOnceWith({
    op:'product.decide',chatId:'B',interactionId:item.id,decision:'allow',memoryScope:'this_chat',
  }))
})

it.each([0,1])('restricts Study consent to a single explicit choice %i, never a shortcut or follow-up',async index=>{
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  const item:Product = {id:'quiz',kind:'question',title:'Test',detail:null,decisions:[],status:'pending',
    purpose:'study_consent',late:false,undoable:false,effect:null,answer:null,questions:[{
      id:'q',prompt:'Создать тест по общим знаниям?',required:true,multiSelect:false,allowFreeText:false,
      options:[{value:'0',label:'Я согласен'},{value:'1',label:'Отмена'}],
    }]}
  const sendMessage=vi.fn()
  render(<Requests chatId="a" decisions={{native:[],resolved:[],product:[item]}}
    agent="Codex" onDecision={vi.fn()} sendMessage={sendMessage}/>)
  expect(screen.queryByRole('textbox')).toBeNull()
  const ok=screen.getByRole('button',{name:'Я согласен'})
  fireEvent.keyDown(document.body,{key:'1'})
  fireEvent.keyDown(document.body,{key:'Enter'})
  expect(capability).not.toHaveBeenCalled()
  const chosen=index ? screen.getByRole('button',{name:'Отмена'}) : ok
  fireEvent.click(chosen)
  fireEvent.click(chosen)
  await waitFor(()=>expect(capability).toHaveBeenCalledExactlyOnceWith({
    op:'product.answer',interactionId:'quiz',chatId:'a',optionIndex:index,
  }))
  expect(sendMessage).not.toHaveBeenCalled()
})

it.each(['en','ru'])('requires explicit chat permission on the correct tool card in %s', async lang => {
  const previous = document.documentElement.lang
  document.documentElement.lang = lang
  try {
    vi.mocked(capability).mockResolvedValue({kind:'ok'})
    const native:Decisions['native'] = [{id:'native',kind:'approval',subject:'tool_use',detail:'Lookup',reason:null,
      itemId:'call',messageId:'a',decisions:['allow_once','allow_chat','deny']}]
    const item:Product = {...pending('native'),kind:'mcp_call',status:'pending',decisions:['allow','allow_chat','deny'],
      mcp:{name:'Notes',operation:'Lookup',connectionId:'notes',recipient:'notes.local',scope:'pending'}}
    render(<Requests chatId="B" agent="Codex" onDecision={vi.fn()} decisions={{native,resolved:[],product:[item]}}/>)
    const name = lang === 'ru' ? 'Разрешить всегда в этом чате' : 'Always allow in this chat'
    const choices = screen.getAllByRole('button',{name})
    expect(choices).toHaveLength(2)
    for (const choice of choices) {
      expect(choice.closest('.perm')?.querySelector('.perm__note')?.textContent).not.toMatch(/\.[A-ZА-Я]/)
    }
    const first = choices[0]!
    expect(first.closest('.perm')?.textContent).toMatch(/SKAZ/)
    expect(choices[1]!.closest('.perm')?.textContent).toContain('Lookup')
    first.focus()
    for (const key of ['Enter','n','N']) {expect(fireEvent.keyDown(first,{key})).toBe(false)}
    expect(fireEvent.keyDown(first,{key:' ',repeat:true})).toBe(false)
    expect(capability).not.toHaveBeenCalled()
    fireEvent.click(first)
    await waitFor(() => expect(screen.getAllByRole('button',{name})).toHaveLength(1))
    expect(capability).toHaveBeenCalledExactlyOnceWith({op:'interactions.resolve',chatId:'B',interactionId:'native',decision:'allow_chat'})
    fireEvent.click(screen.getByRole('button',{name}))
    await waitFor(() => expect(screen.queryByRole('button',{name})).toBeNull())
    expect(capability).toHaveBeenLastCalledWith({op:'product.decide',chatId:'B',interactionId:'native',decision:'allow_chat'})
  } finally {document.documentElement.lang = previous}
})

it('says that the first Codex prompt adds nothing by itself', () => {
  const previous = document.documentElement.lang
  document.documentElement.lang = 'ru'
  try {
    render(<Requests chatId="B" agent="Codex" onDecision={vi.fn()} decisions={{resolved:[],product:[],native:[
      {kind:'approval',id:'native',subject:'tool_use',detail:'skaz_mcp_propose',decisions:['allow_once','deny'],messageId:null,itemId:null,
        reason:'Nothing is added yet. SKAZ will show the address and ask you separately.'}]}}/>)
    const card = screen.getByRole('group',{name:'Разрешить запрос на подключение приложения?'})
    expect(card.textContent).toContain('Пока ничего не добавится')
    expect(card.textContent).not.toContain('Nothing is added')
  } finally {document.documentElement.lang = previous}
})

it.each(['en','ru'])('shows the address before a skill or an app is added in %s', async lang => {
  const previous = document.documentElement.lang
  document.documentElement.lang = lang
  try {
    vi.mocked(capability).mockResolvedValue({kind:'ok'})
    const add = (kind:'mcp_connect'|'skill_install', local = false):Product => ({...pending(kind), kind, status:'pending',
      detail:'https://notes.test/' + kind, setup:{local,verified:false}, decisions:['allow','deny']})
    render(<Requests chatId="B" agent="Codex" onDecision={vi.fn()}
      decisions={{native:[],resolved:[],product:[add('mcp_connect'),add('skill_install')]}}/>)
    const app = screen.getByRole('group',{name:lang === 'ru' ? 'Подключить приложение?' : 'Connect this app?'})
    expect(app.textContent).toContain('https://notes.test/mcp_connect')
    expect(app.textContent).toMatch(lang === 'ru' ? /не проверял издателя.*для всех чатов/ : /not verified the publisher.*for all chats/)
    const skill = screen.getByRole('group',{name:lang === 'ru' ? 'Установить навык?' : 'Install this skill?'})
    expect(skill.textContent).toContain('https://notes.test/skill_install')
    expect(screen.queryByRole('button',{name:/Always allow|всегда/})).toBeNull()
    // Adding is permanent, so the button never says "once".
    expect(app.querySelector('[data-decision="once"]')?.textContent).toBe(lang === 'ru' ? 'Подключить' : 'Connect')
    fireEvent.click(screen.getByRole('button',{name:lang === 'ru' ? 'Установить' : 'Install'}))
    await waitFor(() => expect(capability).toHaveBeenCalledExactlyOnceWith(
      {op:'product.decide',chatId:'B',interactionId:'skill_install',decision:'allow'}))
  } finally {document.documentElement.lang = previous}
})

it('names the skill with its warning before it is installed', () => {
  render(<Requests chatId="B" agent="Codex" onDecision={vi.fn()} decisions={{native:[],resolved:[],product:[{
    ...pending('skill'), kind:'skill_install', status:'pending', detail:'https://github.com/acme/skills', decisions:['allow','deny'],
    setup:{local:false,verified:false,name:'pdf',description:'Works with pdf files',files:3,leftOut:1,
      warning:'Look at this before installing. SKILL.md, line 7: hidden text.'}}]}}/>)
  const card = screen.getByRole('group',{name:'Install this skill?'})
  expect(card.textContent).toContain('pdf · Works with pdf files')
  expect(card.textContent).toContain('Files besides SKILL.md: 3 · Not added (not text or too large): 1')
  expect(screen.getByRole('alert').textContent).toContain('line 7')
})

it('takes the keys of a connection on its card and sends them once with the decision', async () => {
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  render(<Requests chatId="B" agent="Codex" onDecision={vi.fn()} decisions={{native:[],resolved:[],product:[{
    ...pending('app'), kind:'mcp_connect', status:'pending', detail:'npx @acme/notes', decisions:['allow','deny'],
    setup:{local:false,verified:false,package:true,fields:['NOTES_TOKEN','NOTES_SPACE'],
      settings:[{name:'NOTES_TOKEN',value:'{NOTES_TOKEN}'},{name:'NOTES_MODE',value:'read-only {NOTES_SPACE}'}]}}]}}/>)
  const card = screen.getByRole('group',{name:'Connect this app?'})
  expect(card.textContent).toMatch(/run it on this computer.*for all chats/)
  // What the server is started with is shown whole. A row that only repeats a field below is not.
  expect(card.querySelector('dl')?.textContent).toBe('NOTES_MODEread-only {NOTES_SPACE}')
  const connect = screen.getByRole('button',{name:'Connect'})
  const token = screen.getByLabelText<HTMLInputElement>('NOTES_TOKEN')
  expect(token.type).toBe('password')
  expect(connect).toHaveProperty('disabled',true)
  fireEvent.input(token,{target:{value:'private'}})
  expect(connect).toHaveProperty('disabled',true)
  fireEvent.keyDown(token,{key:'Enter'})
  expect(capability).not.toHaveBeenCalled()
  fireEvent.input(screen.getByLabelText('NOTES_SPACE'),{target:{value:' home '}})
  fireEvent.click(connect)
  await waitFor(() => expect(capability).toHaveBeenCalledExactlyOnceWith({op:'product.decide',chatId:'B',interactionId:'app',
    decision:'allow',values:{NOTES_TOKEN:'private',NOTES_SPACE:'home'}}))
})

it('never offers a chat-wide grant when the service provides only once or deny', async () => {
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  const native:Decisions['native'] = [{id:'strict',kind:'approval',subject:'tool_use',detail:'Read',reason:null,
    itemId:'one',messageId:'a',decisions:['allow_once','deny']}]
  render(<Requests chatId="B" agent="Codex" onDecision={vi.fn()} decisions={{native,resolved:[],product:[pending('single')]}}/>)
  expect(screen.queryByRole('button',{name:/Always allow/})).toBeNull()
  fireEvent.click(screen.getAllByRole('button',{name:'Allow once'})[0]!)
  await waitFor(() => expect(capability).toHaveBeenCalledExactlyOnceWith({
    op:'interactions.resolve',chatId:'B',interactionId:'strict',decision:'allow_once',
  }))
})


it.each(['ru','en'])('acknowledges one-use consent if remembering the grant fails (%s)', async lang => {
  const previous = document.documentElement.lang
  document.documentElement.lang = lang
  try {
    vi.mocked(capability).mockResolvedValue({kind:'toolGrantFailed'})
    const native:Decisions['native'] = [{id:'one',kind:'approval',subject:'tool_use',detail:'Lookup',reason:null,
      itemId:'call',messageId:'a',decisions:['allow_once','allow_chat','deny']}]
    render(<Requests chatId="B" agent="Codex" onDecision={vi.fn()} decisions={{native,resolved:[],product:[]}}/>)
    const name = lang==='ru' ? 'Разрешить всегда в этом чате' : 'Always allow in this chat'
    fireEvent.click(screen.getByRole('button',{name}))
    await waitFor(()=>expect(screen.queryByRole('button',{name})).toBeNull())
    expect(toast).toHaveBeenCalledExactlyOnceWith(lang==='ru'
      ? 'Разрешено один раз. Не удалось сохранить разрешение для чата'
      : 'Allowed once. Could not save permission for this chat.', 'error')
    expect(capability).toHaveBeenCalledTimes(1)
  } finally {document.documentElement.lang=previous}
})

function planned(late = false):Product {
  return {id:'q-plan-1',kind:'question',title:'Entropy · 4 questions',detail:null,decisions:[],status:'pending',purpose:'study_plan',
    late,undoable:false,effect:null,answer:null,
    plan:{title:'Entropy',about:'What entropy is and when it grows.',topics:['Definition','Second law'],count:4,types:['choice','short'],knowledge:false},
    questions:[{id:'q-plan-1',prompt:'Entropy · 4 questions',required:true,multiSelect:false,allowFreeText:true,
      options:[{value:'0',label:'Make the test'},{value:'1',label:'Cancel'}]}]}
}

it('approves the plan of a test as it is with one click',async()=>{
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  render(<Requests chatId="a" decisions={{native:[],resolved:[],product:[planned()]}} agent="Codex" onDecision={vi.fn()}/>)
  expect(screen.getByLabelText<HTMLInputElement>('Topic 2').value).toBe('Second law')
  fireEvent.click(screen.getByRole('button',{name:'Make 4 questions'}))
  await waitFor(()=>expect(capability).toHaveBeenCalledExactlyOnceWith({op:'product.answer',chatId:'a',interactionId:'q-plan-1',optionIndex:0}))
})

it('sends a changed plan in words, also after the agent stopped waiting',async()=>{
  vi.mocked(capability).mockResolvedValue({kind:'message',text:'Answer to the question: …'})
  const sendMessage=vi.fn().mockResolvedValue(undefined)
  render(<Requests chatId="a" decisions={{native:[],resolved:[],product:[planned(true)]}} agent="Codex" onDecision={vi.fn()} sendMessage={sendMessage}/>)
  fireEvent.click(screen.getByRole('button',{name:'Remove Second law'}))
  const add=screen.getByLabelText('Add a topic')
  fireEvent.change(add,{target:{value:'Carnot cycle'}})
  fireEvent.keyDown(add,{key:'Enter'})
  fireEvent.click(screen.getByRole('button',{name:'More questions'}))
  fireEvent.click(screen.getByRole('button',{name:'Short answer'}))
  fireEvent.click(screen.getByRole('button',{name:'Open answer'}))
  fireEvent.change(screen.getByLabelText('Anything else to change'),{target:{value:'harder'}})
  fireEvent.click(screen.getByRole('button',{name:'Make 5 questions'}))
  await waitFor(()=>expect(sendMessage).toHaveBeenCalledExactlyOnceWith('Answer to the question: …'))
  expect(capability).toHaveBeenCalledExactlyOnceWith({op:'product.answer',chatId:'a',interactionId:'q-plan-1',
    text:'Make the test like this. What entropy is and when it grows.\nTopics: Definition; Carnot cycle.\nQuestions: 5. Types: one answer, open answer.\nAlso: harder'})
})

it('says when a test will rest on the agent’s own knowledge, and cancels it',async()=>{
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  const item=planned()
  if (item.kind !== 'question' || !item.plan) {throw new Error('A plan was expected.')}
  render(<Requests chatId="a" decisions={{native:[],resolved:[],product:[{...item,plan:{...item.plan,knowledge:true}}]}} agent="Codex" onDecision={vi.fn()}/>)
  expect(screen.getByText(/Codex’s own knowledge/u)).toBeTruthy()
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
  await waitFor(()=>expect(capability).toHaveBeenCalledExactlyOnceWith({op:'product.answer',chatId:'a',interactionId:'q-plan-1',optionIndex:1}))
})

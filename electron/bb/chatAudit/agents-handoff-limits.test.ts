import { expect, it, vi } from 'vitest'
import { continuationPreview } from '../chatContinuation'
import type { BbChatBinding } from '../chatBindings'
import { createBbBatchExport } from '../batchExport'
import { BbBackendError } from '../backend'
import type { BbChatMessage, BbChatRequest, BbChatResponse } from '../../../frontend/src/api/bbChat'
import { fake } from './fakes'

const root: BbChatBinding = {
  chat_id:'root', thread_id:'native-root', project_id:'project', host_id:'host',
  provider_id:'codex', scope:{kind:'all'}, scope_revision:'snapshot-version', title:'Synthetic',
  library_id:'library', model:null, archived_at_ms:null,
}
const created_at = '2026-12-27T00:00:00Z'
function message(i: number, text: string, state: BbChatMessage['state'] = 'done',
  extra: Partial<BbChatMessage> = {}): BbChatMessage {
  return {id:'msg-' + i, seq:i, role:i % 2 ? 'assistant' : 'user', state, parts:[{type:'text',text}],
    created_at, engine:'codex', model:null, input:null, saved_page_id:null, failure:null, ...extra}
}
function page(messages: Array<BbChatMessage>, id = root.chat_id): Extract<BbChatResponse,{kind:'snapshot'}> {
  return fake({kind:'snapshot', source:'bb', archived:false, older:null, chat:{
    id, title:'Synthetic', engine:'codex', model:null, messages, cursor:messages.at(-1)?.seq ?? 0,
    pinned:false, unread:false, state:'idle', folder_ids:[], last_preview:'', created_at, updated_at:created_at,
  }})
}

it('берёт только 12 последних подходящих реплик, отбрасывает незавершённые и системные', () => {
  const messages = Array.from({length: 80}, (_, i) => message(i, 'Запись ' + i + '. English.'));
  messages.push(message(80,'stopped','interrupted'), message(81,'pending','streaming'),
    message(82,'system','done',{role:'system'}))
  const output = continuationPreview(root,page(messages))
  expect(output.text.split('\n\n')).toHaveLength(12)
  expect(output.text).toContain('Запись 68. English.')
  expect(output.text).toContain('Запись 79. English.')
  expect(output.text).not.toMatch(/Запись 67|stopped|pending|system/)
  expect(continuationPreview(root,page([])).text).toBe('')
})

it('обрезает длинную последнюю реплику на 12 000 UTF-16 единицах и не разрезает эмодзи', () => {
  const output = continuationPreview(root,page([message(0,'Very old'),message(1,'🙂'.repeat(9000))]))
  expect(output.text.length).toBeLessThanOrEqual(12_000)
  expect(output.text).not.toContain('Very old')
  expect(output.text).not.toMatch(/[\uD800-\uDBFF]…$/u)
  expect(output.text.endsWith('…')).toBe(true)
})

it('оставляет только показанный текст без файла, источника, активности и скрытых частей', () => {
  const user = message(0,'Краткий вывод', 'done', {
    input:{text:'Краткий вывод', mentions:[],quotes:[],attachments:['fixture-document']},
  })
  const assistant = message(1,'Final', 'done', {
    parts:[
      {type:'text',text:'Final answer'},
      {type:'cite',citation:fake({material_id:'source-id',seg:1,title:'Synthetic citation'})},
      {type:'tool',name:'skaz_plan',label:'Unfinished plan',call_id:'tool',status:'done'},
    ],
  })
  const output=continuationPreview(root,page([user,assistant]))
  expect(output.text).toBe('User: Краткий вывод\n\nAssistant: Final answer')
})

it('читает привязку один раз для каждого BB-чата при пакетной выгрузке', async () => {
  const render = vi.fn(async (op: BbChatRequest) => {
    if (op.op !== 'snapshot') { throw new Error('Unexpected operation') }
    return page([message(0,'Аудит. Synthetic example.')],op.chatId)
  })
  const ids = Array.from({length:64},(_,i) => 'chat-'+i)
  const request = vi.fn(async (method:string, url:string) => {
    if (method === 'GET') {
      const id = url.split('/').at(-1) ?? ''
      if (id === 'legacy') { throw new BbBackendError(404,'BB_BINDING_NOT_FOUND') }
      return {...root,chat_id:id,thread_id:'native-'+id}
    }
    if (url.endsWith('/export')) {
      return {format:'markdown',file_name:'audit.md',content:'Synthetic markdown',scope_revision:'a'.repeat(64)}
    }
    return {written:[],skipped:[]}
  })
  const session = {libraryId:root.library_id,projectId:root.project_id,hostId:root.host_id}
  const consumeTarget = vi.fn(async () => true)
  const batch = createBbBatchExport({backend:fake({ request }),bootstrap:{getSession:() => session},dispatch:render,consumeTarget})
  const results = await batch({path:'/unused/audit',overwrite:false,items:[...ids,'legacy'].map(id => ({id,type:'chat'}))})
  const gets = request.mock.calls.filter(([method]) => method === 'GET').length
  expect(results).toEqual({written:[],skipped:[]})
  expect(render).toHaveBeenCalledTimes(64)
  expect(consumeTarget).toHaveBeenCalledTimes(1)
  expect(gets).toBe(65)
})

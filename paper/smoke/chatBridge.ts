import type { ElectronApplication, Page } from 'playwright'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { CHANNELS } from '../../electron/channels'
import type {
  BbCapabilityRequest, BbCapabilityResponse, BbChatMessage, BbChatQueueItem, BbChatRequest, BbChatResponse, BbChatSnapshot,
  BbResolvedApproval, KbAccounts, KbChatSummary, KbStudyShelfEntry, KbPageRef, KbPage,
  BbNativeInteraction, BbProductInteraction, BbProviderRequest, BbProviderResult, KbCitation, KbMaterial, KbMaterialAdded, KbMaterialSummary, KbMessageInput,
} from '../src/types'

type ProbeRequest = { op?: string; chatId?: string; action?: string; interactionId?: string; afterSeq?: number }
type ProbeTiming = { metric: string; ms: number }
type ChatHarness = {
  paperBB: Array<ProbeRequest>
  addEditQuestion?: (input: KbMessageInput) => void
  product?: Array<BbProductInteraction>
  paperChatMetrics: Array<ProbeTiming>
  paperStream: { manual: boolean; sentAt?: number }
  growAnswer(length: number, chunks: number): void
  step?(label: string, options?: { idle?: boolean; unchanged?: boolean }): void
  finishStep?(): void
  interactionsChanged?(source?: 'interactions' | 'product'): void
  holdNextSnapshot?: boolean
  releaseSnapshot?(): void
  pumpAnswer(ms: number): Promise<{ chunks: number; duration: number }>
  resolveComparison(): void
  addCitations?: (current:KbCitation, earlier:KbCitation)=>void
}

// Installed only in the main process of the disposable test application.
declare global {
  var paperChatHarness: ChatHarness
}

// Opt in before opening Reading notes. Build the two extra references from local passage IDs.
export async function addCitationSamples(app:ElectronApplication, page:Page) {
  const rows = await page.evaluate(async () => {
    const sources:Array<KbCitation> = []
    for (const [title,quote] of [['Colour handout','Blue & gold'],['Earlier handout','First observation']] as const) {
      const result = await window.skaz.request<KbMaterialAdded>({method:'POST',path:'/kb/materials/text',
        body:{folder_id:'fld-inbox',title,text:'Introductory line.\n\n'+quote+' appears inside this sentence.',to_wiki:false}})
      if (!result.ok) {throw new Error(result.detail)}
      const material = await window.skaz.request<KbMaterial>({method:'GET',path:'/kb/materials/'+result.data.material.id})
      if (!material.ok) {throw new Error(material.detail)}
      const fragment = material.data.fragments.find(f => f.text.includes(quote))
      if (!fragment) {throw new Error('Missing local passage')}
      sources.push({material_id:material.data.id,material_title:material.data.title,seg:fragment.seg,
        start_ms:fragment.start_ms,end_ms:fragment.end_ms,page:fragment.page,index:fragment.index,quote,available:true})
    }
    return sources
  })
  await app.evaluate((_electron,items) => {
    const [current,earlier] = items
    const add = globalThis.paperChatHarness.addCitations
    if (!add || !current || !earlier) {throw new Error('Missing citation harness')}
    add(current,earlier)
  },rows)
}

// Let the real account registry verify an isolated CLI fixture. The script
// only reports a login status. All model calls stay in the BB simulator.
async function installDemoLogin(app: ElectronApplication, page: Page) {
  const profile = await app.evaluate(({app}) => process.env.SKAZ_PROFILE === 'test'
    && app.getPath('userData') === process.env.SKAZ_OPTIN_SMOKE_USER_DATA ? app.getPath('userData') : '')
  if (!basename(profile).startsWith('skaz-paper-') || dirname(profile) !== await realpath(tmpdir())) {
    throw new Error('Expected a disposable Paper profile')
  }
  const tools = join(profile,'bb-provider-tools')
  const bin = join(tools,'bin')
  for (const directory of [tools,bin]) {
    await mkdir(directory,{recursive:true,mode:0o700})
    if (await realpath(directory) !== directory) {throw new Error('Unexpected fixture path')}
  }
  const win = process.platform === 'win32'
  const script = win ? '@echo off\r\nif not "%*"=="login status" exit /b 1\r\necho Logged in using ChatGPT\r\n' :
    '#!/bin/sh\n[ "$*" = "login status" ] || exit 1\necho "Logged in using ChatGPT"\n'
  await writeFile(join(bin,win ? 'codex.cmd' : 'codex'),script,{flag:'wx',mode:0o700})
  await page.evaluate(async()=>{
    const result = await window.skaz.request<KbAccounts>({method:'POST',path:'/kb/accounts',
      body:{provider:'chatgpt',kind:'signin',agents:['codex']}})
    if (!result.ok) {throw new Error(result.detail)}
    const account = result.data.accounts.find(row=>row.provider==='chatgpt' && row.state==='ok')
    if (!account || result.data.applied?.codex?.openai !== account.id) {throw new Error('Simulated Codex login was not applied')}
  })
}

/** One disposable Electron process per test. Replace BB IPC only after the
 * isolated local library is ready. This does not test a live provider. */
export async function installChatBridge(app: ElectronApplication, page: Page) {
  const reference = await page.evaluate(async () => {
    const reply = await window.skaz.request<Array<KbMaterialSummary>>({ method: 'GET', path: '/kb/materials', query: { limit: 20 } })
    if (!reply.ok) {throw new Error(reply.detail)}
    const source = reply.data.find(item => item.title === 'Seminar notes')
    if (!source) {throw new Error('Missing isolated seminar fixture')}
    return { id: source.id, title: source.title }
  })
  await app.evaluate(({ ipcMain, clipboard }, { channels, reference }) => {
    for (const channel of [channels.bbChat, channels.bbWatch, channels.bbCapability, channels.bbStatus,
      channels.bbProvider, channels.bbExportItems, channels.saveTextFile]) {ipcMain.removeHandler(channel)}
    clipboard.writeText = async text => { Object.assign(globalThis, { paperCopied: text }) }
    const paperBB: Array<ProbeRequest> = []
    const paperChatMetrics: Array<ProbeTiming> = []
    ipcMain.on(channels.paperTimings, (_, items: Array<ProbeTiming>) => paperChatMetrics.push(...items))
    const paperStream = { manual: false }
    Object.assign(globalThis, { paperBB, paperChatMetrics, paperStream })
    const probe: ChatHarness = {
      paperBB, paperChatMetrics, paperStream,
      growAnswer() { throw new Error('No active answer.') },
      pumpAnswer() { throw new Error('No active answer.') },
      resolveComparison() { throw new Error('No comparison page.') },
    }
    globalThis.paperChatHarness = probe
    let tokenClock: { dispatchedAt: number; contextMs: number } | undefined
    const data = new Map<string, BbChatSnapshot>()
    const queues = new Map<string, Array<BbChatQueueItem>>()
    const baseTime = Date.now()
    function add(id: string, title: string) {
      const date = new Date(baseTime - data.size * 1000).toISOString()
      const chat: BbChatSnapshot = {
        id, title, created_at: date, updated_at: date, engine: 'codex', model: 'paper-demo', effort: 'medium',
        pinned: false, state: 'idle', last_preview: '', recording_material_id: null, folder_ids: [], unread: false,
        archived: false, messages: [], cursor: 0,
      }
      data.set(id, chat)
      return chat
    }
    function append(chat: BbChatSnapshot, role: 'user' | 'assistant', text: string, given?: KbMessageInput) {
      if (data.get(chat.id) !== chat) { throw new Error('Unknown fixture owner.') }
      const seq = ++chat.cursor
      const msg: BbChatMessage = {
        id: chat.id + '-' + seq, role, seq, created_at: new Date().toISOString(), engine: 'codex', model: 'paper-demo',
        parts: [{ type: 'text', text }], state: 'done', work_duration_ms: role === 'assistant' ? 5100 : undefined,
        input: role === 'user' ? given ?? { text, mentions: [], attachments: [], quotes: [] } : null,
        saved_page_id: null, failure: null,
      }
      chat.messages.push(msg)
      return msg
    }
    function requireChat(id: string) {
      const chat = data.get(id)
      if (!chat) {throw new Error('Unknown fixture chat')}
      return chat
    }
    const notes = add('notes', 'Reading notes')
    append(notes, 'user', 'What is in my library?')
    const first = append(notes, 'assistant', 'A reading list.')
    first.parts.unshift({ type: 'tool', name: 'search', label: 'Searched the library', status: 'done', duration_ms: 1130 })
    append(notes, 'user', 'Compare these')
    const answer = append(notes, 'assistant', 'A comparison')
    answer.parts.push({ type: 'cite', citation: { material_id: reference.id, material_title: reference.title, available: true,
      seg: 1, index: 1, start_ms: null, end_ms: null, page: null, quote: 'Reference passage for the reading seminar.' } },
      { type: 'answer_block', id: 'compare', state: 'ready', block: {
        kind: 'compare', title: 'Two views', columns: ['A', 'B'], rows: [{ id: 'r', label: 'Values',
          cells: [{ text: '1', id: '1', src: [], agent: true }, { text: '2', id: '2', src: [], agent: true }] }],
      }, sources: [], hidden: 0, error: null, raw: null, beside: false, link: null, markdown: 'Two views' },
      { type: 'knowledge' })
    probe.addCitations = (current,earlier) => {
      first.parts.push({type:'cite',citation:earlier})
      answer.parts.push({type:'cite',citation:current},
        {type:'cite',citation:{...current,material_id:'removed',material_title:null,quote:null,available:false}})
    }
    const long = add('long', 'Long conversation')
    for (let n = 1; n <= 150; n++) {
      append(long, 'user', 'Question ' + n)
      append(long, 'assistant', 'Answer ' + n)
    }
    const decision = add('decision', 'Decision')
    append(decision, 'user', 'Choose an option')
    decision.state = 'answering'
    decision.waiting_for_user = true
    let requests: Array<BbNativeInteraction> = [
      { kind: 'approval', subject: 'tool_use', id: 'approve', messageId: null, itemId: null, reason: 'Read a passage',
        detail: 'Library search', decisions: ['allow_once', 'deny'] },
      { kind: 'question', id: 'question', messageId: null, itemId: null, questions: [{
        id: 'topic', prompt: 'Which topic?', multiSelect: false, allowFreeText: true, required: true,
        options: [{ value: 'plants', label: 'Plants' }, { value: 'books', label: 'Books' }],
      }] },
    ]
    const plan = add('plan', 'Planning')
    append(plan, 'user', 'Plan a reading session')
    append(plan, 'assistant', 'The reading plan')
    plan.plan = { agent: 'codex', sourceSeq: 2, updated_at: baseTime, steps: [
      { text: 'Read the source', status: 'completed' }, { text: 'Compare the passages', status: 'in_progress' },
      { text: 'Create a summary', status: 'pending' },
    ] }
    notes.plan = { ...plan.plan, sourceSeq: 4, steps: [...plan.plan.steps, { text: 'Share the results', status: 'pending' }] }
    const permissions = add('permissions', 'Permissions')
    // The request id ties both permissions to this question, as the service does.
    append(permissions, 'user', 'Check the source and suggest a correction').bbRequestId = 'permissions-request'
    permissions.state = 'answering'
    permissions.waiting_for_user = true
    const product: Array<BbProductInteraction> = [
      { id: 'web', requestId: 'permissions-request', kind: 'web_search', title: 'Search the web?', detail: 'Reading seminar', status: 'pending', effect: null,
        decisions: ['allow', 'allow_chat', 'deny'], undoable: false, webSearch: { query: 'Reading seminar', engine: 'codex',
          links: [{ title: 'Reading group', url: 'https://example.invalid/', site: 'Example' }] } },
      { id: 'fix', requestId: 'permissions-request', kind: 'wiki_edit', title: 'Correct the summary?', detail: null, status: 'pending', effect: null,
        decisions: ['allow', 'deny'], undoable: false, wikiFix: { before: 'First reading', after: 'Second reading', reason: 'Correct the order' } },
    ]
    probe.product = product
    const math = add('math', 'Fifty formulas')
    append(math, 'user', 'Write out the series')
    append(math, 'assistant', Array.from({ length: 50 }, (_, i) => '$x+' + (i + 1) + '$').join(' · '))
    const tables = add('tables', 'Comparison tables')
    append(tables, 'user', 'Compare the values')
    const report = append(tables, 'assistant', 'A series of ten tables')
    const compare = answer.parts.find(part => part.type === 'answer_block')
    if (!compare || compare.type !== 'answer_block') {throw new Error('Missing fixture comparison')}
    for (let n = 0; n < 9; n++) {report.parts.push({ ...compare, id: 'compare' + n })}
    report.parts.push({ ...compare, id: 'last-table', state: 'drawing', block: null }, { type: 'text', text: 'End of comparison' })
    // A block is only being drawn while its answer is still being written.
    report.state = 'streaming'
    for (let n = 1; n <= 55; n++) {add('list' + n, 'Reading ' + n)}
    add('distant', 'Distant title')
    // Opt in from chatEdit only. The disposable library already has an empty
    // search-rules owner for this ID. Leave the normal catalog untouched.
    probe.addEditQuestion = input => {
      if (data.has('new-question')) {throw new Error('Edit fixture is already in use')}
      const source = add('new-question', 'New question')
      append(source, 'user', 'What is available?')
      append(source, 'assistant', 'A reading list.')
      append(source, 'user', input.text, input)
      append(source, 'assistant', 'First version of the answer.')
    }
    let skillEnabled = true
    const productGrants = new Set<string>()
    ipcMain.handle(channels.bbStatus, () => ({ phase: 'ready' }))
    ipcMain.handle(channels.bbProvider, (_event, input: BbProviderRequest): BbProviderResult => {
      paperBB.push(input)
      if (input.action === 'statuses') {return { ok: true, action: 'statuses',
        providers: (['codex', 'acp-hermes-agent', 'acp-opencode'] as const).map(id => ({
          id, health: 'ready', enabled: true, canInstall: false, canUpdate: false, canSignIn: false, version: null,
        })) }}
      if (input.action === 'models') {
        const ids = input.providerId === 'codex' ? ['paper-demo','paper-second'] :
          input.providerId === 'acp-hermes-agent' ? ['ollama:paper-demo','openrouter:paper-second'] :
          ['ollama/paper-demo','openrouter/paper-second']
        return { ok: true, action: 'models',
          models: ids.map((id, i) => ({ id, displayName: i ? 'Paper Second' : 'Paper Demo',
            isDefault: !i, defaultReasoning: 'medium', reasoning: ['low', 'medium', 'high'], routeProviderId: null })) }
      }
      return { ok: false, error: 'This action is outside the simulated provider.' }
    })
    ipcMain.handle(channels.bbCapability, (event, input: BbCapabilityRequest): BbCapabilityResponse => {
      paperBB.push(input)
      if (input.op === 'toolGrants.list') {return {kind:'toolGrants',nativeCount:0,
        productCount:input.chatId === permissions.id ? productGrants.size : 0}}
      if (input.op === 'toolGrants.clear') {
        if (input.chatId === permissions.id) {productGrants.clear()}
        return {kind:'ok'}
      }
      if (input.op === 'interactions.list') {return { kind: 'interactions', interactions: input.chatId === 'decision' ? requests : [],
        ...(input.chatId === 'new-question' && {throughSeq: 42}) }}
      if (input.op === 'interactions.resolve' || input.op === 'interactions.answer') {
        if (input.chatId !== 'decision' || !requests.some(row => row.id === input.interactionId)) {throw new Error('Missing request')}
        requests = requests.filter(r => r.id !== input.interactionId)
        if (!requests.length) {
          decision.waiting_for_user = false
          decision.state = 'idle'
          append(decision, 'assistant', 'Thank you')
          const eventAt = Date.now()
          event.sender.send(channels.bbChanged, 'decision', { turnId: 'resumed', eventAt,
            items: [{ fragmentId: 'reply', text: 'Thank you', firstSeq: 1, lastSeq: 1, createdAt: eventAt }] })
        }
        return { kind: 'ok' }
      }
      if (input.op === 'product.list') {return { kind: 'product', interactions: input.chatId === permissions.id ? product : [] }}
      if (input.op === 'product.decide') {
        const item = product.find(p => p.id === input.interactionId && input.chatId === permissions.id)
        if (!item) {throw new Error('Missing permission')}
        if (input.decision === 'allow_chat') {productGrants.add(item.id)}
        item.status = input.decision === 'deny' ? 'denied' : 'allowed'
        if (item.setup && item.status === 'allowed') {item.effect = 'applied'}
        if (product.every(p => p.status !== 'pending')) {
          permissions.waiting_for_user = false
          permissions.state = 'idle'
          append(permissions, 'assistant', 'Here is the revised source.')
        }
        return { kind: 'ok' }
      }
      if (input.op === 'usage.get') {
        const counts = { input: 55, output: 31, cachedInput: 0, cacheReadInput: 0, cacheWriteInput: 0, reasoningOutput: 0 }
        return { kind: 'usage', usage: { total: counts, last: counts, context: { usedTokens: 86, windowTokens: 100 } } }
      }
      if (input.op === 'skills.list') {return { kind: 'skills', skills: [
        { id: 'study', name: 'Study guide', scope: 'bb-project', providers: ['codex'], description: 'Study together',
          command: '/study-guide', enabled: skillEnabled },
      ] }}
      if (input.op === 'skills.get') {return { kind: 'skill', content: 'Notes for the study guide.' }}
      if (input.op === 'skills.setEnabled') { skillEnabled = input.enabled; return { kind: 'ok' } }
      throw new Error('Unexpected chat capability')
    })
    ipcMain.handle(channels.bbWatch, (event, id: string | null) => {
      if (!id) {return}
      paperBB.push({ op: 'watch', chatId: id })
      const chat = data.get(id)
      if (chat === tables) {
        Object.assign(probe, { resolveComparison() {
          report.parts[10] = { ...compare, id: 'last-table' }
          report.state = 'done'
          event.sender.send(channels.bbChanged, id)
        } })
      }
      if (chat?.title !== 'New question' || chat.state !== 'answering') {return}
      let firstAt: number | undefined
      const sender = event.sender
      let length = 0
      let sequence = 12
      probe.step = (label, options) => {
        const message = chat.messages.at(-1)
        if (!message) {throw new Error('No active message')}
        if (!options?.unchanged) {
          chat.state = options?.idle ? 'idle' : 'answering'
          message.state = 'streaming'
          const previous = message.parts.at(-1)
          if (previous?.type === 'tool') {previous.status = 'done'}
          message.parts.push({type:'tool', name:'search', label, status:'running', duration_ms:null})
          chat.cursor++
        }
        sender.send(channels.bbChanged, id, undefined, ['steps'])
      }
      probe.finishStep = () => {
        const step = chat.messages.at(-1)?.parts.at(-1)
        if (step?.type !== 'tool') {throw new Error('No running tool')}
        step.status = 'done'
        chat.cursor++
        sender.send(channels.bbChanged, id, undefined, ['steps'])
      }
      probe.interactionsChanged = (source = 'interactions') => sender.send(channels.bbChanged, id, undefined, [source])
      Object.assign(probe, { growAnswer(count: number, chunks: number) {
        const message = chat.messages.at(-1)
        if (!message || count <= length || chat.state !== 'answering') {throw new Error('No active answer')}
        const text = message.parts[0]
        if (text?.type !== 'text') {throw new Error('Unexpected fixture text')}
        for (let i = 0; i < chunks; i++) {
          const start = length % 10
          const content = text.text + 'More text '.repeat(Math.ceil((count - length + start) / 10)).slice(start, start + count - length)
          text.text = content
          length = content.length
          const eventAt = Date.now()
          firstAt ??= eventAt
          sender.send(channels.bbChanged, id, { turnId: 'live', eventAt, receivedAt: eventAt, ...tokenClock, items: [
            { fragmentId: 'live-text', text: content, firstSeq: 1, lastSeq: ++sequence, createdAt: firstAt },
          ] })
          tokenClock = undefined
          count += 10
        }
      }, async pumpAnswer(ms: number) {
        const start = performance.now()
        let chunks = 0
        // Timestamp each real delivery. Do not fast-forward or merge timers
        // if the process cannot sustain the synthetic 50 Hz input.
        while (performance.now() - start < ms && chat.state === 'answering' && !sender.isDestroyed()) {
          probe.growAnswer(length + 1, 1)
          chunks++
          const remaining = start + chunks * 20 - performance.now()
          await new Promise(resolve => { setTimeout(resolve, Math.max(1, remaining)) })
        }
        return { chunks, duration: performance.now() - start }
      } })
      if (paperStream.manual) {return}
      for (let n = 1; n <= 12; n++) {
        setTimeout(() => {
          if (sender.isDestroyed() || chat.state !== 'answering') {return}
          const text = 'Streaming ' + 'answer '.repeat(n)
          length = text.length
          const message = chat.messages.at(-1)
          if (message) {message.parts = [{ type: 'text', text }]}
          const eventAt = Date.now()
          firstAt ??= eventAt
          sender.send(channels.bbChanged, id, { turnId: 'live', receivedAt: Date.now(), eventAt, ...tokenClock,
            items: [{ fragmentId: 'live-text', text, firstSeq: 1, lastSeq: n, createdAt: firstAt }] })
          tokenClock = undefined
        }, n * 35)
      }
    })
    type Request = BbChatRequest & { offset?: number; limit?: number }
    type Response = BbChatResponse & { total?: number }
    ipcMain.handle(channels.bbChat, async (_event, request: Request): Promise<Response> => {
      paperBB.push(request)
      if (request.op === 'list') {
        const start = request.offset ?? 0
        const rows = [...data.values()].filter(c => (request.includeArchived || !c.archived)
          && (!request.search || c.title.toLocaleLowerCase().includes(request.search.toLocaleLowerCase())))
        const chats = rows.slice(start, start + (request.limit ?? rows.length)).map(chat => {
          const { messages: _messages, cursor: _cursor, plan: _plan, ...summary } = chat
          return summary
        })
        return { kind: 'list', chats, total: rows.length, boundChatIds: [...data.keys(), 'notes', 'new-question', 'decision', 'plan', 'long'] }
      }
      if (request.op === 'previewSources') {
        const {mentions,attachments,quotes} = request.input
        return {kind:'sources',requires_visual:false,can_text_only:attachments.length>0,sources:[
          ...mentions.map((_,index) => ({kind:'mention' as const,index,state:'included' as const})),
          ...attachments.map((_,index) => ({kind:'attachment' as const,index,state:'included' as const})),
          ...quotes.map((_,index) => ({kind:'quote' as const,index,state:'included' as const})),
        ]}
      }
      if (request.op === 'send') {
        probe.paperStream.sentAt = Date.now()
        const began = performance.now()
        const text = request.input.text
        const chat = request.chatId ? requireChat(request.chatId) : add(text === 'New question' ? 'new-question' : globalThis.crypto.randomUUID(), text)
        const queued = chat.state === 'answering' && request.mode !== 'steer'
        if (queued) {
          const items = queues.get(chat.id) ?? []
          items.push({ id: request.requestId, text, createdAt: Date.now() })
          queues.set(chat.id, items)
        } else {
          append(chat, 'user', text, request.input)
          const answer = append(chat, 'assistant', text === 'New question' ? '' : 'A reply to ' + text)
          if (text === 'New question') {
            tokenClock = { dispatchedAt: Date.now(), contextMs: performance.now() - began }
            // Hold the transport long enough for an actual optimistic frame.
            await new Promise(resolve => { setTimeout(resolve, 120) })
            chat.state = 'answering'
            answer.state = 'streaming'
            answer.bbAssistant = { turnId: 'live', fragments: [
              { id: 'live-text', sourceSeqStart: 2, sourceSeqEnd: 2, partStart: 0, partEnd: 1 },
            ] }
          }
        }
        return { kind: 'sent', chatId: chat.id, requestId: request.requestId, delivery: queued ? 'queued' : 'sent' }
      }
      if (request.op === 'snapshot' && request.chatId === 'legacy') {return { kind: 'legacy', chatId: 'legacy' }}
      // This fixture has no cancellable preparation. The send receipt still
      // determines whether the renderer needs to stop an already delivered turn.
      if (request.op === 'cancelSend') {return { kind: 'done' }}
      const chat = requireChat(request.chatId)
      if (request.op === 'snapshot') {
        const end = request.before?.anchorSeq ?? chat.messages.length
        const start = Math.max(0, end - 40)
        const result: Response = { kind: 'snapshot', source: 'bb', archived: !!chat.archived, chat: { ...chat, messages: chat.messages.slice(start, end) },
          older: start > 0 ? { anchorId: String(start), anchorSeq: start } : null }
        if (probe.holdNextSnapshot) {
          probe.holdNextSnapshot = false
          const previous = structuredClone(result)
          await new Promise<void>(resolve => { probe.releaseSnapshot = resolve })
          return previous
        }
        return result
      }
      if (request.op === 'saveAnswer') {
        const message = chat.messages.find(row => row.role === 'assistant' && row.id === request.messageId)
        if (!message) {throw new Error('Unknown answer')}
        message.saved_page_id = request.pageId ?? 'pg-test-analysis'
        return { kind: 'saved', page: { id: message.saved_page_id, kind: request.pageId ? 'note' : 'analysis',
          title: request.pageId ? 'Агентные системы' : 'Compare these',
          warning: request.pageId ? 'Two sentences without a source were left out.' : null } }
      }
      if (request.op === 'export') {return { kind: 'export', file_name: 'notes.md', content: chat.title + ' · ' + request.format, format: request.format }}
      if (request.op === 'previewContinuation') {return { kind: 'continuation', version: '1', text: 'History of ' + chat.title }}
      if (request.op === 'archive' || request.op === 'restore') {chat.archived = request.op === 'archive'}
      if (request.op === 'rename') {chat.title = request.title}
      if (request.op === 'markRead') {chat.unread = false}
      if (request.op === 'deleteArchived' && chat.archived && request.confirmed) {data.delete(chat.id)}
      if (request.op === 'configure') { chat.model = request.model ?? null; chat.effort = request.reasoning ?? null }
      if (request.op === 'queue') {return { kind: 'queue', items: queues.get(chat.id) ?? [] }}
      if (request.op === 'queueSend' || request.op === 'queueDelete') {
        const rows = queues.get(chat.id) ?? []
        const item = rows.find(row => row.id === request.queuedId)
        queues.set(chat.id, rows.filter(row => row.id !== request.queuedId))
        if (request.op === 'queueSend' && item) {
          chat.state = 'idle'
          append(chat, 'user', item.text)
          append(chat, 'assistant', 'Queued answer')
          return { kind: 'done', delivery: 'sent' }
        }
      }
      if (request.op === 'stop') {
        chat.state = 'idle'
        const tail = chat.messages.at(-1)
        if (tail) {tail.state = 'cancelled'}
      }
      return { kind: 'done' }
    })
    ipcMain.handle(channels.saveTextFile, () => ({ saved: true }))
    ipcMain.handle(channels.bbExportItems, () => { throw new Error('No external export in the simulated provider.') })
  }, { channels: CHANNELS, reference })
  await installDemoLogin(app,page)
}

// Opt in before opening Decision. The command, file and permission are inert
// examples from chat53.js SAMPLE, adapted to the choices offered by BB.
export async function installDecisionCards(app: ElectronApplication, mode: 'questions' | 'approvals') {
  const ids = { messageId: null, itemId: null }
  const cards: Array<BbNativeInteraction> = mode === 'questions' ? [
    { ...ids, kind: 'question', id: 'review', questions: [
      { id: 'topics', prompt: 'Which topics?', multiSelect: true, required: true, allowFreeText: false,
        options: [{ label: 'Plants', value: 'plants', description: 'Botany notes' },
          { label: 'Books', value: 'books' }, { label: 'Reviews', value: 'reviews' }] },
      { id: 'format', prompt: 'Which format?', multiSelect: false, required: true, allowFreeText: true,
        options: [{ label: 'Cards', value: 'cards' }, { label: 'Test', value: 'test' }] },
      { id: 'extra', prompt: 'Anything else?', multiSelect: false, required: false, allowFreeText: true, options: [] },
    ] },
  ] : [
    { ...ids, kind: 'approval', id: 'command', subject: 'command', decisions: ['allow_once', 'deny'],
      detail: 'python plan_reviews.py fsrs-params.csv --deck "Scheduling algorithms" --until 2027-01-24',
      reason: 'Counts the review dates for each card with your fitted parameters.', note: '~/Anki/export' },
    { ...ids, kind: 'approval', id: 'file', subject: 'file_change', decisions: ['allow_once', 'deny'],
      detail: 'notes/fsrs.md', reason: 'Adds the fitted weights to your notes, under «Parameters».' },
    { ...ids, kind: 'approval', id: 'plan', subject: 'plan', decisions: ['allow_once', 'deny'],
      reason: 'Nothing changes until you start it.', detail: ['Fit FSRS weights on revlog.csv',
        'Rebuild the deck «Scheduling algorithms» with the new intervals', 'Add 23 review dates to your calendar'].join('\n') },
    // normalizeNative in electron/bb/interactions.ts only permits denial for folder grants.
    { ...ids, kind: 'approval', id: 'grant', subject: 'permission_grant', decisions: ['deny'],
      reason: 'The agent needs to read your Anki export for this chat.', detail: 'Read ~/Anki/export' },
  ]
  await app.evaluate(({ ipcMain }, { channel, cards }) => {
    const probe = globalThis.paperChatHarness
    if (!probe) {throw new Error('Decision cards require the disposable chat fixture')}
    const resolved: Array<BbResolvedApproval> = []
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_, input: BbCapabilityRequest): BbCapabilityResponse => {
      probe.paperBB.push(input)
      if (input.chatId !== 'decision') {throw new Error('Unexpected chat for decision cards')}
      if (input.op === 'toolGrants.list') {return {kind:'toolGrants',nativeCount:0,productCount:0}}
      if (input.op === 'toolGrants.clear') {return {kind:'ok'}}
      if (input.op === 'interactions.list') {return { kind: 'interactions', interactions: cards, resolved }}
      if (input.op === 'product.list') {return { kind: 'product', interactions: [] }}
      if (input.op === 'usage.get') {return { kind: 'usage', usage: { total: null, last: null, context: null } }}
      if (input.op === 'skills.list') {return { kind: 'skills', skills: [] }}
      const card = cards[0]
      if (input.op === 'interactions.resolve' && card?.kind === 'approval' && card.id === input.interactionId &&
          card.decisions.includes(input.decision)) {
        resolved.push({ part: { ...card, decisions: [] }, decision: input.decision })
      } else if (input.op !== 'interactions.answer' || card?.kind !== 'question' || card.id !== input.interactionId) {
        throw new Error('Unexpected decision')
      }
      cards.shift()
      return { kind: 'ok' }
    })
  }, { channel: CHANNELS.bbCapability, cards })
}

// Opt in before opening Permissions. Nothing is contacted or installed.
export async function installSetupCards(app: ElectronApplication) {
  await app.evaluate(() => {
    const product = globalThis.paperChatHarness?.product
    if (!product) {throw new Error('Setup cards require the disposable chat fixture')}
    const card = { requestId: 'permissions-request', status: 'pending', effect: null, undoable: false,
      setup: { local: false, verified: false } } as const
    product.splice(0, product.length,
      { ...card, id: 'skill', kind: 'skill_install', title: 'Install a skill', decisions: ['allow', 'deny'],
        detail: 'https://github.com/example/skills/tree/main/lecture-brief' },
      { ...card, id: 'app', kind: 'mcp_connect', title: 'Connect an app', decisions: ['allow', 'deny'],
        detail: 'https://notes.example.org/mcp' })
  })
}

// The first native prompt is cancelled. Only the disposable process receives
// the suggested name and contents. Nothing is written to the filesystem.
export async function captureChatDownloads(app: ElectronApplication) {
  await app.evaluate(({ ipcMain }, channel) => {
    const probe = globalThis.paperChatHarness
    if (!probe) {throw new Error('Expected the disposable chat fixture')}
    let attempts = 0
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_, file: { suggested_name: string; text: string }) => {
      const capture = { op: 'save-text', file }
      probe.paperBB.push(capture)
      attempts++
      return { saved: attempts > 1 }
    })
  }, CHANNELS.saveTextFile)
}

// Only studyTest has the saved deck and wiki page. Keep their real IDs and
// replace just the conversation shown in the temporary "Early observations".
export async function installStudyAnswer(app: ElectronApplication, page: Page) {
  const isolated = await app.evaluate(({ app }) => process.env.SKAZ_PROFILE === 'test' &&
    app.getPath('userData') === process.env.SKAZ_OPTIN_SMOKE_USER_DATA)
  if (!isolated) {throw new Error('Expected the disposable study profile')}
  const sample = await page.evaluate(async () => {
    const chats = await window.skaz.request<Array<KbChatSummary>>({
      method: 'GET', path: '/kb/chats', query: { limit: 20 },
    })
    const decks = await window.skaz.request<Array<KbStudyShelfEntry>>({
      method: 'GET', path: '/kb/paper/study/section', query: { section: 'decks', limit: 20 },
    })
    const pages = await window.skaz.request<Array<KbPageRef>>({
      method: 'GET', path: '/kb/wiki/paper', query: { kind: 'concept', limit: 20 },
    })
    const owner = chats.ok && chats.data.find(row => row.title === 'Early observations')
    const deck = decks.ok && decks.data.find(row => row.title === 'Garden cards')
    const ref = pages.ok && pages.data.find(row => row.title === 'Field notes')
    if (!deck || !owner || !ref) {throw new Error('Expected the Study seed')}
    const wiki = await window.skaz.request<KbPage>({ method: 'GET', path: '/kb/wiki/pages/' + ref.id })
    const block = wiki.ok && wiki.data.blocks.find(item => item.text.includes('iris'))
    if (!block) {throw new Error('Missing local source block')}
    const material = await window.skaz.request<KbMaterialAdded>({ method: 'POST', path: '/kb/materials/text',
      body: { folder_id: 'fld-inbox', title: 'Seminar notes', text: 'Reference passage for the reading seminar.', to_wiki: false } })
    if (!material.ok) {throw new Error(material.detail)}
    return { owner, deck, ref, block, source: material.data.material.id }
  })
  await installChatBridge(app, page)
  const { owner, deck, ref, block, source } = sample
  const base = { created_at: owner.created_at, engine: owner.engine, model: owner.model, failure: null,
    saved_page_id: null, state: 'done' as const }
  const text = 'Read @Seminar notes and @Field notes'
  const chat = { ...owner, cursor: 2, messages: [
    { ...base, role: 'user', seq: 1, id: 'ask', parts: [{ type: 'text', text }], input: {
      text, attachments: [], quotes: [], mentions: [
        { type: 'material', id: source, title: 'Seminar notes' }, { type: 'page', id: ref.id, title: ref.title },
      ],
    } },
    { ...base, role: 'assistant', seq: 2, id: 'answer', input: null, parts: [
      { type: 'tool', name: 'search', label: 'Read seminar notes', status: 'done', target: { type: 'material', id: source } },
      { type: 'tool', name: 'search', label: 'Look up extra passages', status: 'error' },
      { type: 'text', text: 'Here are the cards from the seminar.' },
      { type: 'study', kind: 'deck', id: 'garden', title: deck.title, engine: owner.engine, origin: 'show', mode: 'all',
        place: 'chat', position: 0, side: 'question', total: 6, held_back: 0, cards: [], questions: [], result: null,
        groups: { new: 6, learning: 0, known: 0, hard: 0 }, save: { status: 'saved', page_id: deck.page_id, path: '' },
        chat_id: owner.id, message_id: 'answer' },
      { type: 'wiki_fix', id: 'proposal', page: { id: ref.id, kind: ref.kind, title: ref.title }, block_id: block.id,
        before: block.text, after: 'An iris has three blue petals and three sepals.', reason: 'Shorten the wording.',
        status: 'proposed', available: true },
    ] },
  ] } satisfies BbChatSnapshot
  await app.evaluate(({ ipcMain }, { channel, owner, chat }) => {
    const probe = globalThis.paperChatHarness
    if (!probe) {throw new Error('Missing chat fixture')}
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_, request: BbChatRequest): BbChatResponse => {
      probe.paperBB.push(request)
      if (request.op === 'list') {return { kind: 'list', chats: [owner], boundChatIds: [owner.id] }}
      if (request.op === 'cancelSend' || request.chatId !== owner.id) {throw new Error('Unexpected study chat')}
      if (request.op === 'snapshot') {return { kind: 'snapshot', source: 'bb', chat, older: null, archived: false }}
      if (request.op === 'queue') {return { kind: 'queue', items: [] }}
      if (request.op === 'markRead') {return { kind: 'done' }}
      throw new Error('This study fixture is read-only')
    })
  }, { channel: CHANNELS.bbChat, owner, chat })
  await page.reload()
  await page.locator('.kb-app[data-ready=true]').waitFor()
}

import { describe, expect, it, vi } from 'vitest';
import { createProductBbCapabilities } from './productCapabilities';

vi.mock('./artifacts', () => ({ saveWorkspaceArtifact: vi.fn() }));

const chatId = 'chat-paper';
const interactionId = 'q-pick';
const target = { op: 'product.answer', chatId, interactionId };
const question = { id: interactionId, prompt: 'Which one?', options: [{ label: 'First', value: '0' },
  { label: 'Second', value: '1' }], allowFreeText: true, required: true, multiSelect: false };
type TestReply = { kind: string; text?: string; extra?: boolean } |
  { keys: Array<string>; productCount: number; private?: string };

function fixture(interactions?: ReadonlyArray<object>) {
  const thread = { id: 'thread', projectId: 'project', providerId: 'codex', archivedAt: null,
    visibility: 'visible', deletedAt: null };
  const native = { get: vi.fn(), resolve: vi.fn() };
  const session = { hostId: 'host', libraryId: 'library', projectId: thread.projectId,
    client: { threads: { get: vi.fn().mockResolvedValue(thread), interactions: native } } };
  const getSession = vi.fn().mockReturnValue(session);
  const post = vi.fn<(path: string, body?: unknown) => Promise<TestReply>>().mockResolvedValue({ kind: 'ok' });
  const binding = { chat_id: chatId, project_id: thread.projectId, thread_id: thread.id, provider_id: thread.providerId,
    host_id: session.hostId, library_id: session.libraryId, archived_at_ms: null };
  const request = vi.fn().mockImplementation(async (method: string, path: string, body?: unknown) => {
    if (method === 'POST') { return post(path, body); }
    if (path.endsWith('/bindings/' + chatId)) { return binding; }
    return { interactions: interactions ?? [{ id: interactionId, title: question.prompt, kind: 'question', status: 'pending',
      questions: [question], late: true, decisions: ['allow'], undoable: true, private: 'do not show' }] };
  });
  return { call: createProductBbCapabilities({ bootstrap: { getSession }, backend: { request } }), post, request,
    getSession, native, binding, thread, getThread:session.client.threads.get };
}

describe('Chat tool grants', () => {
  const route = '/kb/internal/bb/tool-grants/' + chatId;
  const owner = { thread_id:'thread', project_id:'project', host_id:'host', provider_id:'codex' };
  const list = { op:'toolGrants.list', chatId };
  const clear = { op:'toolGrants.clear', chatId };
  const empty = { keys:[], productCount:0 };
  const mcp = 'mcp:ext-012345678abc:orders';

  it('returns only distinct native and product counts and rechecks the bound thread for each operation', async () => {
    const { call, post, request, native, getThread } = fixture();
    post.mockResolvedValueOnce({ keys:['web_search','web_read','calculate',mcp,mcp], productCount:2, private:'PRIVATE' })
      .mockResolvedValueOnce(empty).mockResolvedValueOnce(empty);
    expect(await call(list)).toStrictEqual({ kind:'toolGrants', nativeCount:4, productCount:2 });
    expect(await call(clear)).toStrictEqual({ kind:'ok' });
    expect(await call(list)).toStrictEqual({ kind:'toolGrants', nativeCount:0, productCount:0 });
    expect(request.mock.calls).toEqual(['list','clear','list'].flatMap(action => [
      ['GET','/kb/internal/bb/bindings/' + chatId], ['POST', route, { ...owner, action }],
    ]));
    expect(getThread).toHaveBeenCalledTimes(3);
    expect(getThread).toHaveBeenCalledWith({threadId:owner.thread_id});
    expect(native.resolve).not.toHaveBeenCalled();
  });

  it.each(['acp-hermes-agent','acp-opencode'])('uses the actual %s binding after changing agents', async providerId => {
    const { call, request, post, binding, thread, getThread } = fixture();
    request.mockResolvedValueOnce({...binding, thread_id:'next-thread',provider_id:providerId});
    getThread.mockResolvedValueOnce({...thread,id:'next-thread',providerId});
    post.mockResolvedValueOnce({keys:[],productCount:2});
    expect(await call(list)).toStrictEqual({kind:'toolGrants',nativeCount:0,productCount:2});
    expect(post).toHaveBeenCalledExactlyOnceWith(route,{...owner,action:'list',thread_id:'next-thread',provider_id:providerId});
  });

  it('does not let the renderer grant access, supply a key or replace the thread identity', async () => {
    const { call, request } = fixture();
    for (const input of [{op:'toolGrants.grant',chatId,key:mcp}, {...list, key:mcp}, {...clear, key:mcp},
      {...clear, action:'grant'}, {...list, thread_id:'other'}, {...clear, providerId:'other'},
      {...clear,chatId:'../other'}, {...list,chatId:''}, {op:'toolGrants.clear'}]) {
      await expect(call(input)).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
  });

  it.each([list,clear])('requires a live matching chat and native thread for $op', async input => {
    const { call, request, post, binding, thread, getThread } = fixture();
    for (const mismatch of [{chat_id:'elsewhere'}, {library_id:'elsewhere'}, {project_id:'elsewhere'},
      {host_id:'elsewhere'}, {thread_id:'elsewhere'}, {provider_id:'acp-opencode'}, {archived_at_ms:100}]) {
      request.mockResolvedValueOnce({...binding,...mismatch});
      await expect(call(input)).rejects.toThrow();
    }
    for (const mismatch of [{id:'elsewhere'}, {projectId:'elsewhere'}, {providerId:'acp-opencode'},
      {visibility:'hidden'}, {archivedAt:100}, {deletedAt:100}]) {
      getThread.mockResolvedValueOnce({...thread,...mismatch});
      await expect(call(input)).rejects.toThrow();
    }
    expect(post).not.toHaveBeenCalled();
  });

  it.each([list,clear])('rejects a stale library both before and after posting $op', async input => {
    const first = fixture();
    first.getThread.mockImplementationOnce(async () => {
      first.getSession.mockReturnValue(undefined);
      return first.thread;
    });
    await expect(first.call(input)).rejects.toThrow('active library changed');
    expect(first.post).not.toHaveBeenCalled();
    const second = fixture();
    second.post.mockImplementationOnce(async () => {
      second.getSession.mockReturnValue(undefined);
      return empty;
    });
    await expect(second.call(input)).rejects.toThrow('active library changed');
    expect(second.post).toHaveBeenCalledTimes(1);
  });

  it.each([list,clear])('never reports zero grants or success when the backend rejects $op', async input => {
    const { call, post } = fixture();
    post.mockRejectedValueOnce(new Error('Binding expired.'));
    await expect(call(input)).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([list,clear])('rejects invalid grant data for $op without returning a partial count', async input => {
    const { call, request, binding } = fixture();
    const invalid = [null, {}, {keys:[]}, {productCount:0}, {...empty,keys:'calculate'},
      ...[-1,0.5,'1',Number.MAX_SAFE_INTEGER + 1].map(productCount=>({keys:[],productCount})),
      ...[null,{},'command','web_search ', 'mcp:ext-012345678abc:', 'mcp:ext-012345678abz:orders',
        mcp + '/private', mcp + 'x'.repeat(256)].map(key=>({...empty,keys:['web_search',key]}))];
    for (const data of invalid) {
      request.mockResolvedValueOnce(binding).mockResolvedValueOnce(data);
      await expect(call(input)).rejects.toThrow();
    }
    expect(request).toHaveBeenCalledTimes(invalid.length * 2);
  });

  it('does not confirm a reset while either permission store still has entries', async () => {
    const { call, post } = fixture();
    post.mockResolvedValueOnce({keys:[mcp],productCount:0}).mockResolvedValueOnce({keys:[],productCount:1});
    await expect(call(clear)).rejects.toThrow();
    await expect(call(clear)).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(2);
  });
});

describe('Native interaction session ownership', () => {
  const approval = { kind: 'approval', subject: { kind: 'tool_use', tool: 'test' }, availableDecisions: ['allow_once', 'deny'] };
  const row = { id: interactionId, threadId: 'thread', providerId: 'codex', status: 'pending' };
  const choice = { chatId, interactionId, op: 'interactions.resolve', decision: 'allow_once' };
  it.each([
    [approval, choice],
    [approval, { ...choice, decision: 'deny' }],
    [{ kind: 'user_question', questions: [question] },
      { chatId, interactionId, op: 'interactions.answer', answers: [{ questionId: question.id, selected: ['0'] }] }],
  ] as const)('blocks stale decision %# if the library closes while reading a pending interaction', async (payload, input) => {
    const { call, getSession, native, post } = fixture();
    native.get.mockImplementationOnce(async () => {
      getSession.mockReturnValue(undefined);
      return { ...row, payload };
    });
    await expect(call(input)).rejects.toThrow('active library changed');
    expect(native.resolve).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
  it('still sends an explicit decision once to the same library', async () => {
    const { call, native } = fixture();
    native.get.mockResolvedValue({ ...row, payload: approval });
    await expect(call(choice)).resolves.toEqual({ kind: 'ok' });
    expect(native.resolve).toHaveBeenCalledExactlyOnceWith({ threadId: row.threadId, interactionId,
      resolution: { decision: 'allow_once', grantedPermissions: null } });
  });
  it('never offers a follow-up into another library after an expired native answer', async () => {
    const { call, native, getSession, post } = fixture();
    const original = { ...row, payload: { kind: 'user_question', questions: [question] } };
    native.get.mockResolvedValueOnce(original).mockImplementationOnce(async () => {
      getSession.mockReturnValue(undefined);
      return { ...original, status: 'interrupted' };
    });
    native.resolve.mockRejectedValueOnce({ status: 409 });
    await expect(call({ chatId, interactionId, op: 'interactions.answer',
      answers: [{ questionId: question.id, selected: ['0'] }] })).rejects.toThrow('active library changed');
    expect(native.resolve).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });
});

it('passes only valid UTC web decision anchors and a native call ID to Paper', async () => {
  const webSearch = { engine:'codex', query:'example', requestedAt:'2026-12-14T12:30:01Z',
    decidedAt:'2026-12-14T12:30:02Z', callId:'web-call-1' };
  const base = { title:'Search the web', kind:'web_search', status:'allowed', decisions:[] };
  const { call } = fixture([{ ...base, id:'r1', webSearch }, { ...base, id:'r2',
    webSearch:{ ...webSearch, requestedAt:'not a timestamp', decidedAt:'12', callId:'not an identifier' } }]);
  const reply = await call({op:'product.list',chatId});
  expect(reply).toMatchObject({interactions:[
    {id:'r1',webSearch:{requestedAt:Date.parse(webSearch.requestedAt),decidedAt:Date.parse(webSearch.decidedAt),call_id:'web-call-1'}},
    {id:'r2',webSearch:{query:'example'}},
  ]});
  expect(JSON.stringify(reply)).not.toMatch(/not a timestamp|not an identifier/);
  if (reply.kind !== 'product') {throw new Error('Expected permissions');}
  expect(reply.interactions[1]?.webSearch?.decidedAt).toBeUndefined();
});

describe('BB wiki cards', () => {
  it('carries the action, the new title and the links, and drops what a card cannot show', async () => {
    const wiki = { action: 'rename', newTitle: 'Цикл Карно и КПД', linkingPages: 2, more: 0, private: 'do not show',
      changes: [{ op: 'add', before: null, after: 'Text' }, { op: 'grant', before: null, after: 'x' }] };
    const { call } = fixture([{ id: interactionId, title: 'Цикл Карно', kind: 'wiki_edit',
      status: 'pending', decisions: ['allow', 'deny'], wiki }]);
    const response = await call({ op: 'product.list', chatId });
    expect(response).toMatchObject({ interactions: [{ wiki: { action: 'rename', newTitle: 'Цикл Карно и КПД', linkingPages: 2,
      changes: [{ op: 'add', before: null, after: 'Text' }] } }] });
    expect(JSON.stringify(response)).not.toContain('do not show');
    expect(JSON.stringify(response)).not.toContain('grant');
  });
});

describe('BB product questions', () => {
  it('projects a late question with no approval or undo authority', async () => {
    const { call } = fixture();
    const response = await call({ op: 'product.list', chatId });
    expect(response).toMatchObject({ kind: 'product', interactions: [{ id: interactionId, kind: 'question',
      status: 'pending', late: true, questions: [question], decisions: [], undoable: false }] });
    expect(JSON.stringify(response)).not.toContain('do not show');
  });
  it('posts a choice or text and forwards the backend’s follow-up only for a late answer', async () => {
    const { call, post } = fixture();
    const path = '/kb/internal/bb/product/chat-paper/q-pick/answer';
    expect(await call({ ...target, optionIndex: 0 })).toEqual({ kind: 'ok' });
    expect(post).toHaveBeenLastCalledWith(path, { option_index: 0 });
    post.mockResolvedValue({ kind: 'message', text: 'Answer to the question: Other', extra: true });
    expect(await call({ ...target, text: 'Other' })).toEqual({ kind: 'message', text: 'Answer to the question: Other' });
    expect(post).toHaveBeenLastCalledWith(path, { text: 'Other' });
    post.mockResolvedValue({ kind: 'message', text: '' });
    await expect(call({ ...target, text: 'Other' })).rejects.toThrow();
  });
  it('rejects ambiguous answers and invalid bindings before the call', async () => {
    const { call, request } = fixture();
    for (const invalid of [{}, { text: '' }, { text: 'x', optionIndex: 1 }, { optionIndex: -1 },
      { optionIndex: 4 }, { optionIndex: 0.1 }, { text: 'yes', threadId: 'other' }, { interactionId: '../', text: 'a' }]) {
      await expect(call({ ...target, ...invalid })).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
  });
  it('never forwards a message into another library if the session changed during the answer', async () => {
    const { call, post, getSession } = fixture();
    post.mockImplementation(async () => {
      getSession.mockReturnValue(undefined);
      return { kind: 'message', text: 'Answer to the question: Other' };
    });
    await expect(call({ ...target, text: 'Other' })).rejects.toThrow('active library changed');
  });
});

describe('Connected apps and memory', () => {
  it('preserves dispatch ownership, long previews, exact scopes, safe failures and expiring file metadata', async () => {
    const mcp = { connectionId: 'ext-000000000001', operation: 'read', name: 'My library',
      scope: 'pending', recipient: 'https://example.org/notes' };
    const detail = JSON.stringify({ data: 'я'.repeat(20_000) + 'X' });
    const file = { id: 'file-000000000001', name: 'paper.pdf', mime: 'application/pdf', size: 500, expiresAt: 5000 };
    const memory = { kind: 'instruction', scope: 'choose', retention: 'until_deleted' };
    const row = { id: 'perm1', title: 'read', kind: 'mcp_call', status: 'pending', decisions: ['allow', 'deny'] };
    const { call } = fixture([{ ...row, mcp, detail, requestId: 'request-1' },
      { ...row, id: 'perm2', mcp: { ...mcp, files: [file], scope: 'once' }, status: 'allowed', effect: 'applied' },
      { ...row, id: 'perm3', mcp: { ...mcp, failure: 'timeout', scope: 'auto' }, status: 'allowed', effect: 'failed' },
      { ...row, id: 'perm4', kind: 'me_edit', memory }]);
    expect(await call({ op: 'product.list', chatId })).toMatchObject({ interactions: [
      { requestId: 'request-1', mcp, detail }, { mcp: { files: [file] } },
      { mcp: { scope: 'auto', failure: 'timeout' } }, { memory },
    ] });
  });

  it('shows an agent request to add a skill or a server as a decision for this one source', async () => {
    const row = { id: 'perm1', title: 'Connect an app', kind: 'mcp_connect', status: 'pending', undoable: true,
      detail: 'https://notes.test/mcp', setup: { local: false, verified: false, token: 'secret' },
      decisions: ['allow', 'allow_chat', 'deny'] };
    const { call } = fixture([row, { ...row, id: 'perm2', kind: 'skill_install', detail: null },
      { ...row, id: 'perm3', status: 'allowed', effect: 'failed', decisions: [],
        setup: { local: true, verified: false, failure: 'The server requires sign-in.' } }]);
    const result = await call({ op: 'product.list', chatId });
    expect(result).toMatchObject({ interactions: [
      { kind: 'mcp_connect', detail: 'https://notes.test/mcp', decisions: ['allow', 'deny'], undoable: false },
      { kind: 'skill_install', decisions: ['deny'] },
      { effect: 'failed', setup: { local: true, failure: 'The server requires sign-in.' } },
    ] });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('shows how a server is started and sends the typed keys only with the decision', async () => {
    const setup = { local: false, verified: false, package: true, files: 0, leftOut: 0,
      settings: [{ name: 'NOTES_TOKEN', value: '{NOTES_TOKEN}' }], fields: ['NOTES_TOKEN'] };
    const row = { id: 'perm1', title: 'Connect an app', kind: 'mcp_connect', status: 'pending',
      detail: 'npx @acme/notes', setup, decisions: ['allow', 'deny'] };
    const skill = { ...row, id: 'perm2', kind: 'skill_install', setup: { local: false, verified: false, name: 'pdf',
      description: 'Works with pdf files', files: 3, leftOut: 1, warning: 'Look at this before installing.' } };
    const { call, post } = fixture([row, skill, { ...row, id: 'perm3', setup: { ...setup, fields: ['a b'] } },
      { ...row, id: 'perm4', setup: { ...setup, settings: [{ name: 'PATH' }] } }]);
    expect(await call({ op: 'product.list', chatId })).toMatchObject({ interactions: [
      { setup: { package: true, settings: setup.settings, fields: setup.fields }, decisions: ['allow', 'deny'] },
      { setup: skill.setup, decisions: ['allow', 'deny'] }, { decisions: ['deny'] }, { decisions: ['deny'] },
    ] });
    const action = { op: 'product.decide', chatId, interactionId, decision: 'allow', values: { NOTES_TOKEN: ' private ' } };
    await call(action);
    expect(post).toHaveBeenCalledWith('/kb/internal/bb/product/chat-paper/q-pick/decide',
      { decision: 'allow', values: { NOTES_TOKEN: 'private' } });
    for (const wrong of [{ decision: 'deny' }, { values: {} }, { values: { 'a b': 'x' } }, { values: { a: ' ' } }]) {
      const refused = call({ ...action, ...wrong });
      await expect(refused).rejects.toThrow('Invalid agent capability request.');
      await expect(refused).rejects.not.toThrow('private');
    }
  });

  it('loads older records and keeps only one copy of overlapping decisions', async () => {
    const { call, request } = fixture();
    const row = { id: 'perm1', title: 'read', kind: 'mcp_call', status: 'denied', decisions: [] };
    request.mockResolvedValueOnce({ chat_id: chatId, project_id: 'project', thread_id: 'thread',
      provider_id: 'codex', host_id: 'host', library_id: 'library', archived_at_ms: 1 })
      .mockResolvedValueOnce({ interactions: [row], nextOffset: 100 })
      .mockResolvedValueOnce({ interactions: [row, { ...row, id: 'older' }] });
    expect(await call({ op: 'product.list', chatId })).toMatchObject({ interactions: [{ id: row.id }, { id: 'older' }] });
    expect(request).toHaveBeenLastCalledWith('GET', '/kb/internal/bb/product/chat-paper?offset=100');
  });

  it('passes an explicit memory choice only on an allowed decision', async () => {
    const { call, post } = fixture();
    const action = { op: 'product.decide', chatId, interactionId, decision: 'allow', memoryScope: 'this_chat' };
    await call(action);
    expect(post).toHaveBeenCalledWith('/kb/internal/bb/product/chat-paper/q-pick/decide',
      { decision: 'allow', memoryScope: 'this_chat' });
    await expect(call({ ...action, decision: 'deny' })).rejects.toThrow();
  });
});

describe('Plan of a test', () => {
  const plan = { title: 'Entropy', about: 'What entropy is.', topics: ['Definition', 'Second law'], count: 4,
    types: ['short', 'choice'], knowledge: true };
  const options = [{ value: '0', label: 'Make the test' }, { value: '1', label: 'Cancel' }];
  const row = { id: interactionId, kind: 'question', title: 'Entropy · 4 questions', purpose: 'study_plan', plan,
    status: 'pending', questions: [{ ...question, options }], late: false };

  it('reaches Paper with its topics, and a changed plan goes back as words', async () => {
    const { call, post } = fixture([{ ...row, plan: { ...plan, extra: 'x' } }]);
    const listed = await call({ op: 'product.list', chatId });
    expect(listed).toMatchObject({ interactions: [{ purpose: 'study_plan', plan: { ...plan, types: ['choice', 'short'] } }] });
    expect(JSON.stringify(listed)).not.toContain('extra');
    await call({ ...target, text: 'Only the definition' });
    expect(post).toHaveBeenCalledWith('/kb/internal/bb/product/chat-paper/q-pick/answer', { text: 'Only the definition' });
  });

  it.each([
    ['no topics', { ...plan, topics: [] }], ['a missing plan', null], ['too many questions', { ...plan, count: 900 }],
    ['an unknown type', { ...plan, types: ['essay'] }],
  ])('stays an ordinary question with %s', async (_, broken) => {
    const { call } = fixture([{ ...row, plan: broken }]);
    const listed = await call({ op: 'product.list', chatId });
    expect(listed).toMatchObject({ interactions: [{ kind: 'question', status: 'pending', questions: [{ options }] }] });
    expect(JSON.stringify(listed)).not.toContain('study_plan');
  });
});

describe('General knowledge study consent', () => {
  const prompt = { ...question, allowFreeText: false, options: [
    { value: '0', label: 'Я согласен' }, { value: '1', label: 'Отмена' },
  ] };
  const consent = { id: interactionId, kind: 'question', title: prompt.prompt, purpose: 'study_consent',
    status: 'pending', questions: [prompt], late: false, requestId: 'turn-one' };

  it('delivers the original two choices to Paper without any automatic decision or text entry', async () => {
    const { call, post } = fixture([{ ...consent, auto: true, decisions: ['allow'], undoable: true,
      questions: [{ ...prompt, allowFreeText: true }] }]);
    const result = await call({ op: 'product.list', chatId });
    expect(result).toMatchObject({ kind: 'product', interactions: [{ ...consent, decisions: [], undoable: false }] });
    expect(JSON.stringify(result)).not.toContain('"auto":true');
    expect(post).not.toHaveBeenCalled();
  });

  it.each([0, 1])('accepts only the explicit %i button once, even with an overlapping click', async optionIndex => {
    const { call, post } = fixture([consent]);
    const clicked = { ...target, optionIndex };
    const results = await Promise.allSettled([call(clicked), call(clicked)]);
    expect(results.filter(row => row.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: { kind: 'ok' } }]);
    await expect(call(clicked)).rejects.toThrow();
    expect(post).toHaveBeenCalledExactlyOnceWith('/kb/internal/bb/product/chat-paper/q-pick/answer',
      { option_index: optionIndex });
  });

  it('never substitutes typed text, an out-of-range choice or a late dispatch for consent', async () => {
    const { call, post } = fixture([consent]);
    await expect(call({ ...target, text: 'Я согласен' })).rejects.toThrow();
    await expect(call({ ...target, optionIndex: 2 })).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ kind: 'message', text: 'Я согласен' });
    await expect(call({ ...target, optionIndex: 0 })).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('never downgrades a study id with missing purpose to a free-text question', async () => {
    const id = 'q-study-0123456789ab';
    const { call, post } = fixture([{ ...consent, id, purpose: undefined, questions: [{ ...question, id }] }]);
    await expect(call({ ...target, interactionId: id, text: 'Я согласен' })).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('fails closed on expired, malformed and already answered consent cards', async () => {
    for (const change of [
      { late: true }, { status: 'answered' }, { status: 'cancelled' }, { questions: [] },
      { questions: [{ ...prompt, options: [...prompt.options].reverse() }] },
      { questions: [{ ...prompt, options: prompt.options.slice(1) }] },
      { questions: [{ ...prompt, multiSelect: true }] },
    ]) {
      const { call, post } = fixture([{ ...consent, ...change }]);
      await expect(call({ ...target, optionIndex: 0 })).rejects.toThrow();
      expect(post).not.toHaveBeenCalled();
    }
  });
});

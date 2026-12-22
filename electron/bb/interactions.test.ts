import { describe, expect, it, vi } from 'vitest';
import { createBbCapabilities } from './interactions';
import type { BbCapabilitiesDependencies, BbCapabilitySdk } from './interactions';
import type { CapabilityValue } from './capabilityValues';

const chatId = 'chat-review';
const threadId = 'thr-review';
const interactionId = 'pint-review';
const providerId = 'acp-hermes-agent';
const nativeFields = { id: interactionId, threadId, providerId, status: 'pending', turnId: 'turn-exact' };
const humanizer = {
  id: 'plugin-skill', name: 'humanizer', description: 'Curated SKAZ skill',
  scope: 'plugin', pluginId: 'skaz', providers: [], filePath: '/approved/humanizer/SKILL.md',
};

function setup(payload: CapabilityValue, owner = providerId, archived = false, toolGrants?: BbCapabilitiesDependencies['toolGrants']) {
  const interactions = {
    list: vi.fn(async () => [payload]),
    get: vi.fn(async () => payload),
    resolve: vi.fn(async (_input: Parameters<BbCapabilitySdk['threads']['interactions']['resolve']>[0]) => null),
  };
  const sdk: BbCapabilitySdk = {
    threads: {
      interactions,
      async context() { return { usage: { usedTokens: 20, modelContextWindow: 1000, estimated: true } }; },
      events: { async list() {
        return { events: [{ type: 'thread/tokenUsage/updated', data: { tokenUsage: {
          total: { inputTokens: 20, outputTokens: 7, cachedInputTokens: 0 },
          last: { inputTokens: 9, outputTokens: 7, reasoningOutputTokens: 2 },
        } } }] };
      } },
    },
    skills: {
      async list() { return { skills: [humanizer, { ...humanizer, id: 'native-skill', scope: 'provider-user' }] }; },
      async listFiles() { return { files: ['SKILL.md'], truncated: false }; },
      async getContent(input) { return { content: '# ' + input.path }; },
    },
    projects: { async commands() { return { commands: [{ name: 'humanizer', source: 'skill' }] }; } },
  };
  const setHumanizerEnabled = vi.fn(async () => {});
  const call = createBbCapabilities({
    toolGrants,
    assertSession: vi.fn(),
    getClient: () => sdk,
    async resolveBinding() { return { threadId, projectId: 'project', providerId: owner, environmentId: null, archived }; },
    product: { async list() { return []; }, async decide() {}, async undo() {}, async answer() { return { kind: 'ok' }; } },
    skills: { async isHumanizerEnabled() { return false; }, setHumanizerEnabled },
  });
  return { sdk, interactions, call, setHumanizerEnabled };
}

const pending = (id: string, method = 'orders', extra: Array<{name: string; value: string}> = []) =>
    ({ ...nativeFields, id, providerId: 'codex', payload: {
      kind: 'provider-codex/mcp-elicitation', data: { kind: 'tool_approval', serverName: 'skaz',
        toolName: 'skaz_mcp_call', params: [{ name: 'connection_id', value: 'ext-0123456789ab' },
          { name: 'tool', value: JSON.stringify(method) }, ...extra] } } });
describe('Chat tool grants', () => {
  const key = 'mcp:ext-0123456789ab:orders';
  const list = { op: 'interactions.list', chatId };
  const allow = { op: 'interactions.resolve', chatId, interactionId, decision: 'allow_chat' };
  const fixture = (initial: Array<string> = []) => {
    const keys = new Set(initial);
    const store = vi.fn<NonNullable<BbCapabilitiesDependencies['toolGrants']>>(async (id, _binding, action, value) => {
      if (action === 'grant' && value) { keys.add(value); }
      if (action === 'clear') { keys.clear(); }
      return { keys: id === chatId ? [...keys] : [], productCount: 0 };
    });
    return { ...setup(pending(interactionId), 'codex', false, store), store, keys };
  };
  it('remembers only the verified operation, resolving once per subsequent request even during concurrent polls', async () => {
    const { call, interactions, keys } = fixture();
    expect(await call(list)).toMatchObject({interactions: [{decisions:['allow_once','allow_chat','deny']}]});
    await call(allow);
    expect([...keys]).toEqual([key]);
    interactions.list.mockResolvedValue([pending('next')]);
    interactions.get.mockResolvedValue(pending('next'));
    expect(await call({...list, chatId: 'other'})).toMatchObject({interactions: [{id:'next'}]});
    const polls = await Promise.all([call(list), call(list)]);
    for (const poll of polls) { expect(poll).toMatchObject({interactions: []}); }
    expect(interactions.resolve).toHaveBeenCalledTimes(2);
    expect(interactions.resolve).toHaveBeenLastCalledWith({threadId, interactionId:'next',
      resolution: {kind:'request_answer', value:{action:'accept'}}});
    interactions.list.mockResolvedValue([pending('different', 'cancel')]);
    expect(await call(list)).toMatchObject({interactions:[{id:'different'}]});
    await call({op:'toolGrants.clear',chatId});
    interactions.list.mockResolvedValue([pending('new')]);
    expect(await call(list)).toMatchObject({interactions:[{id:'new'}]});
    expect(interactions.resolve).toHaveBeenCalledTimes(2);
  });
  it('does not trust changed operations, ambiguous params, stale status or the renderer', async () => {
    const { call, interactions, keys } = fixture();
    await expect(call(allow)).rejects.toThrow();
    await call(list);
    interactions.get.mockResolvedValue(pending(interactionId, 'cancel'));
    await expect(call(allow)).rejects.toThrow();
    keys.add(key);
    expect(await call(list)).toMatchObject({interactions:[{decisions:['allow_once','deny']}]});
    interactions.list.mockResolvedValue([pending('bad', 'orders', [{name:'tool',value:'orders'}])]);
    expect(await call(list)).toMatchObject({interactions:[{decisions:['allow_once','deny']}]});
    interactions.list.mockResolvedValue([pending('expired')]);
    interactions.get.mockResolvedValue({...pending('expired'), status:'resolved'});
    await call(list);
    expect(interactions.resolve).not.toHaveBeenCalled();
  });
  it('falls back to manual approval on storage failure and never saves a failed decision', async () => {
    const { call, interactions, store, keys } = fixture();
    store.mockRejectedValueOnce(new Error('unavailable'));
    expect(await call(list)).toMatchObject({interactions:[{decisions:['allow_once','deny']}]});
    await call(list);
    interactions.resolve.mockRejectedValueOnce(new Error('expired'));
    await expect(call(allow)).rejects.toThrow();
    expect(keys.size).toBe(0);
  });
  it('reports partial failure when main accepted the request but could not persist the grant', async () => {
    const { call, interactions, store } = fixture();
    await call(list);
    store.mockRejectedValueOnce(new Error('offline'));
    await expect(call(allow)).resolves.toEqual({kind:'toolGrantFailed'});
    await expect(call(allow)).rejects.toThrow();
    expect(interactions.resolve).toHaveBeenCalledTimes(1);
  });
});

describe('Codex MCP tool requests', () => {
  const request = { ...nativeFields, providerId: 'codex', payload: {
    kind: 'provider-codex/mcp-elicitation', title: 'Do not trust this title',
    data: { kind: 'tool_approval', serverName: 'skaz', toolName: 'skaz_web_search',
      params: [{name:'query',value:'Python versions'}, {name:'other',value:'private'}] },
  } };
  it.each(['deny', 'allow_once'] as const)('shows the actual SKAZ tool and passes only the explicit %s', async decision => {
    const { interactions, call } = setup(request, 'codex');
    const list = await call({ op:'interactions.list', chatId });
    expect(list).toMatchObject({interactions:[{ kind:'approval', subject:'tool_use',
      detail:'skaz_web_search', note:'Python versions', decisions:['allow_once','deny'] }]});
    expect(JSON.stringify(list)).not.toMatch(/trust this|private/);
    expect(interactions.resolve).not.toHaveBeenCalled();
    await call({ op:'interactions.resolve', chatId, interactionId, decision });
    expect(interactions.resolve).toHaveBeenCalledExactlyOnceWith({threadId, interactionId,
      resolution:{kind:'request_answer',value:{action:decision === 'deny' ? 'decline' : 'accept'}}});
  });
  it('does not fabricate a decision from a persisted Codex request_answer with no action', async () => {
    const { sdk, interactions, call } = setup(request, 'codex', true);
    sdk.threads.events.list = async () => [{
      type:'system/interaction/lifecycle', seq:42, threadId, scope:{kind:'turn',turnId:'turn-exact'},
      data:{interaction:{...request,status:'resolved',origin:{kind:'provider',providerId:'codex'},
        resolution:{kind:'request_answer'}}},
    }];
    expect(await call({op:'interactions.list',chatId})).toMatchObject({interactions:[],resolved:[]});
    expect(interactions.resolve).not.toHaveBeenCalled();
  });
  it('projects an external tool by connection and operation, without leaking arguments', async () => {
    const item = { ...request, payload: { ...request.payload, data: {
      ...request.payload.data, toolName: 'skaz_mcp_call', params: [
        { name: 'connection_id', value: '"ext-000000000001"' }, { name: 'tool', value: 'list_notes' },
        { name: 'arguments', value: 'secret' },
      ],
    } } };
    const { call } = setup(item, 'codex');
    const pending = await call({ op:'interactions.list', chatId });
    expect(pending).toMatchObject({ interactions:[{ detail:'ext-000000000001 · list_notes' }] });
    expect(JSON.stringify(pending)).not.toContain('secret');
    const { sdk, interactions, call: history } = setup(item, 'codex', true);
    sdk.threads.events.list = async () => [{
      type: 'system/interaction/lifecycle', seq: 4, threadId,
      scope: { kind: 'turn', turnId: 'turn-exact' },
      data: { interaction: { ...item, status: 'resolved', origin: { kind: 'provider', providerId: 'codex' },
        resolution: { kind: 'request_answer', value: { action: 'decline' } } } },
    }];
    const resolved = await history({ op:'interactions.list', chatId });
    expect(interactions.list).not.toHaveBeenCalled();
    expect(resolved).toMatchObject({ interactions: [], resolved: [{ decision: 'deny', part: {
      detail: 'list_notes', decisions: [], messageId: 'bb-turn:turn-exact',
    } }] });
    expect(JSON.stringify(resolved)).not.toContain('secret');
  });

  it.each(['skaz_skill_install', 'skaz_mcp_propose'])('explains that %s adds nothing before the SKAZ decision', async toolName => {
    const { call } = setup({ ...request, payload: { ...request.payload, data: {
      ...request.payload.data, toolName, params: [{ name: 'url', value: 'https://notes.test/?key=secret' }] } } }, 'codex');
    const result = await call({ op: 'interactions.list', chatId });
    expect(result).toMatchObject({ interactions: [{ detail: toolName, decisions: ['allow_once', 'deny'],
      reason: expect.stringContaining('Nothing is added yet') }] });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('never treats a title or an unrelated server as an SKAZ tool grant', async () => {
    const { call } = setup({...request, payload:{...request.payload,
      data:{...request.payload.data, serverName:'not-skaz'}}}, 'codex');
    await expect(call({ op:'interactions.resolve', chatId, interactionId, decision:'allow_once' })).rejects.toThrow();
  });
});

const freeReply = (questionId: string, freeText: string) => ({ op: 'interactions.answer', chatId, interactionId,
  answers: [{ questionId, selected: [], freeText }] });

describe('pending BB questions', () => {
  const question = { id: 'pick', prompt: 'Choose a subject', multiSelect: false, allowFreeText: false };

  it.each([2, 4, 6])('keeps a question with %i choices and ignores extra fields', async size => {
    const options = Array.from({ length: size }, (_, n) => ({ label: 'Choice ' + n, value: String(n) }));
    const { call, interactions } = setup({ ...nativeFields, payload: { kind: 'user_question',
      questions: [{ ...question, options, unfamiliar: 'do not echo' }] } });
    const response = await call({ op: 'interactions.list', chatId });
    expect(response).toMatchObject({ interactions: [{ kind: 'question', questions: [{ ...question, options }] }] });
    expect(JSON.stringify(response)).not.toContain('do not echo');
    await call({ op: 'interactions.answer', chatId, interactionId,
      answers: [{ questionId: 'pick', selected: [String(size - 1)] }] });
    expect(interactions.resolve).toHaveBeenCalledOnce();
  });

  it('keeps the original prompt and offers text for a malformed question', async () => {
    const { call, interactions } = setup({ ...nativeFields, payload: { kind: 'user_question', questions: [
      { id: question.id, prompt: question.prompt, options: 'unknown', allowFreeText: true },
    ] } });
    expect(await call({ op: 'interactions.list', chatId })).toMatchObject({ interactions: [{
      kind: 'question', questions: [{ id: 'pick', prompt: question.prompt, allowFreeText: true, options: [] }],
    }] });
    await call(freeReply('pick', 'Two'));
    expect(interactions.resolve).toHaveBeenCalledWith({ threadId, interactionId, resolution: {
      kind: 'user_answer', answers: { pick: { selected: [], freeText: 'Two' } },
    } });
  });

  it('uses a message for a missing question id, never inventing an SDK resolution', async () => {
    const { call, interactions } = setup({ ...nativeFields, payload: { kind: 'user_question', questions: [
      { question: question.prompt },
    ] } });
    expect(await call({ op: 'interactions.list', chatId })).toMatchObject({ interactions: [{
      kind: 'question', questions: [{ id: interactionId, prompt: question.prompt, allowFreeText: true }],
    }] });
    expect(await call(freeReply(interactionId, 'Two'))).toEqual({ kind: 'message', text: 'Answer to the question: Two' });
    expect(interactions.resolve).not.toHaveBeenCalled();
  });

  it('uses an ordinary message only after verifying the interrupted interaction belongs to this chat', async () => {
    const old = { ...nativeFields, status: 'interrupted', payload: { kind: 'user_question',
      questions: [{ ...question, allowFreeText: true }] } };
    const { call, interactions } = setup(old);
    expect(await call(freeReply('pick', 'One'))).toEqual({ kind: 'message', text: 'Answer to the question: One' });
    expect(interactions.resolve).not.toHaveBeenCalled();
    for (const change of [{ status: 'resolved' }, { threadId: 'elsewhere' }, { providerId: 'codex' }]) {
      await expect(setup({ ...old, ...change }).call(freeReply('pick', 'One'))).rejects.toThrow();
    }
  });

  it('does not duplicate an answer when a conflicting resolution already succeeded', async () => {
    const pending = { ...nativeFields, payload: { kind: 'user_question',
      questions: [{ ...question, allowFreeText: true }] } };
    const { call, interactions } = setup(pending);
    interactions.get.mockResolvedValueOnce(pending).mockResolvedValueOnce({ ...pending, status: 'resolved' });
    interactions.resolve.mockRejectedValueOnce({ status: 409 });
    await expect(call(freeReply('pick', 'One'))).rejects.toThrow();
  });

  it('returns a label for a declined answer and refuses to repeat an uncertain network response', async () => {
    const { call, interactions } = setup({ ...nativeFields, payload: { kind: 'user_question', questions: [
      { ...question, options: [{ label: 'First', value: 'f' }, { label: 'Second', value: 's' }] },
    ] } });
    const reply = { op: 'interactions.answer', chatId, interactionId, answers: [{ questionId: 'pick', selected: ['s'] }] };
    interactions.resolve.mockRejectedValueOnce({ status: 400 }).mockRejectedValueOnce(new Error('Offline'));
    expect(await call(reply)).toEqual({ kind: 'message', text: 'Answer to the question: Second' });
    await expect(call(reply)).rejects.toThrow('Offline');
  });
});

describe('BB interaction history', () => {
  const subject = { kind: 'command', itemId: 'item-cmd', command: 'python count.py', cwd: '/reviews' };
  const payload = { kind: 'approval', subject, reason: 'Count reviews' };
  const lifecycle = {
    id: 'event-id', type: 'system/interaction/lifecycle', seq: 42, threadId, createdAt: 1000,
    scope: { kind: 'turn', turnId: nativeFields.turnId },
    data: { interaction: {
      id: interactionId, status: 'resolved', origin: { kind: 'provider', providerId, providerRequestId: 'request' },
      payload, statusReason: null, resolution: { decision: 'deny' },
    } },
  };

  it.each(['SKILL.md', '/private/secret/SKILL.md', 'secret.txt', 'SKILL.md?token=secret'])(
    'for a native read, forwards only the known skill filename from %s', async title => {
      const provider = 'acp-opencode';
      const read = {
        kind: 'approval', availableDecisions: ['allow_once', 'deny'], reason: 'secret reason',
        subject: { kind: 'tool_use', itemId: 'item-2', tool: 'read', args: { path: '/secret' },
          presentation: { title, detail: 'secret detail', icon: { glyph: 'FileText' } } },
      };
      const { call, sdk, interactions } = setup({ ...nativeFields, providerId: provider, payload: read }, provider);
      const display = { subject: 'tool_use', messageId: 'bb-turn:turn-exact', itemId: 'item-2', detail: 'read',
        ...(title === 'SKILL.md' && { note: 'SKILL.md' }), reason: null };
      const pending = await call({ op: 'interactions.list', chatId });
      expect(pending).toMatchObject({ interactions: [{ ...display, decisions: ['allow_once', 'deny'] }] });
      expect(interactions.resolve).not.toHaveBeenCalled();
      interactions.list.mockResolvedValue([]);
      sdk.threads.events.list = async () => [{ ...lifecycle, data: { interaction: {
        ...lifecycle.data.interaction, origin: { kind: 'provider', providerId: provider }, payload: read,
      } } }];
      const history = await call({ op: 'interactions.list', chatId });
      expect(history).toMatchObject({ resolved: [{ decision: 'deny', part: {
        ...display, decisions: [], resolvedAt: lifecycle.createdAt, resolvedSeq: lifecycle.seq,
      } }] });
      const combined = JSON.stringify([pending, history]);
      expect(combined).not.toMatch(/secret|private|FileText/);
      expect(combined.includes('SKILL.md')).toBe(title === 'SKILL.md');
    });

  it('shows confirmed question history only for its turn, without replaying a resolution or revealing typed text', async () => {
    const { sdk, call, interactions } = setup(null);
    const prompt = { id: 'topic', prompt: 'Topic?', multiSelect: false, required: true, allowFreeText: true,
      options: [{ value: 'plants', label: 'Trees', description: 'Botany' }, { value: 'history', label: 'History' }] };
    const event = (id: string, selected: Array<string>, freeText?: string, status = 'resolved') => ({
      ...lifecycle, data: { interaction: { ...lifecycle.data.interaction, id, status,
        payload: { kind: 'user_question', questions: [prompt] },
        resolution: { kind: 'user_answer', answers: { topic: { selected, freeText } } },
      } },
    });
    const foreign = event('other', ['plants']);
    foreign.data.interaction.origin = { ...foreign.data.interaction.origin, providerId: 'other' };
    sdk.threads.events.list = async () => [
      event('one', ['plants']), event('one', ['plants']), event('two', [], 'Private answer'),
      event('cancelled', [], undefined, 'interrupted'), event('unknown', ['unknown']),
      event('busy', [], 'waiting', 'resolving'), event('invalid', ['plants', 'history']),
      { ...event('elsewhere', ['plants']), threadId: 'elsewhere' }, { ...event('unbound', ['plants']), scope: { kind: 'thread' } },
      foreign,
    ];
    const report = await call({ op: 'interactions.list', chatId });
    expect(report).toMatchObject({ interactions: [], resolved: [], throughSeq: 42, questions: [
      { id: 'one:topic', messageId: 'bb-turn:turn-exact', question: 'Topic?', status: 'answered', answer: 'Trees', options: [] },
      { id: 'two:topic', status: 'superseded', allow_other: true, answer: null, options: [
        { label: 'Trees', description: 'Botany' }, { label: 'History' }] },
      { id: 'cancelled:topic', status: 'cancelled', options: [] },
    ] });
    expect(JSON.stringify(report)).not.toContain('Private answer');
    expect(interactions.resolve).not.toHaveBeenCalled();
  });

  it.each(['allow_once', 'deny'] as const)('recovers %s after restarting with only the stored BB event', async (decision) => {
    const request = { ...nativeFields, payload: { ...payload, availableDecisions: ['allow_once', 'deny'] } };
    const before = setup(request);
    expect(await before.call({ op: 'interactions.resolve', chatId, interactionId, decision })).toEqual({ kind: 'ok' });
    const resolution = before.interactions.resolve.mock.calls[0]![0].resolution;
    // Create a new handler and SDK. BB lists no pending requests after this decision.
    const after = setup({ ...request, status: 'resolved', resolution });
    after.interactions.list.mockResolvedValue([]);
    after.sdk.threads.events.list = async (query) => {
      expect(query).toEqual({ threadId, types: ['system/interaction/lifecycle'], order: 'asc', limit: 100 });
      return [{ ...lifecycle, data: { interaction: { ...lifecycle.data.interaction, resolution } } }];
    };
    expect(await after.call({ op: 'interactions.list', chatId })).toMatchObject({
      kind: 'interactions', interactions: [], throughSeq: 42,
      resolved: [{ decision, part: { kind: 'approval', subject: 'command', detail: subject.command,
        messageId: 'bb-turn:turn-exact', itemId: 'item-cmd', decisions: [], id: interactionId,
        resolvedAt: 1000, resolvedSeq: 42 } }],
    });
    await expect(after.call({ op: 'interactions.resolve', chatId, interactionId, decision })).rejects.toThrow('no longer available');
    expect(after.interactions.resolve).not.toHaveBeenCalled();
  });

  it('does not infer decisions, import another thread or provider, or revive a pending event', async () => {
    const { sdk, call } = setup(null);
    const entry = lifecycle.data.interaction;
    sdk.threads.events.list = async () => [
      { ...lifecycle, threadId: 'other' },
      { ...lifecycle, data: { interaction: { ...entry, origin: { kind: 'provider', providerId: 'other' } } } },
      { ...lifecycle, data: { interaction: { ...entry, status: 'resolving' } } },
      { ...lifecycle, data: { interaction: { ...entry, status: 'interrupted' } } },
      { ...lifecycle, data: { interaction: { ...entry, status: 'pending' } } },
      { ...lifecycle, data: { interaction: { ...entry, resolution: null } } },
      { ...lifecycle, data: { interaction: { ...entry, resolution: { decision: 'allow_for_session' } } } },
      { ...lifecycle, data: { interaction: { ...entry, resolution: { decision: 'unknown' } } } },
    ];
    expect(await call({ op: 'interactions.list', chatId })).toMatchObject({ interactions: [], resolved: [] });
  });

  it('advances by sequence, deduplicates events and restores a standalone decision without a tool id', async () => {
    const { sdk, call } = setup(null);
    const loose = { ...lifecycle, scope: { kind: 'thread' }, data: { interaction: { ...lifecycle.data.interaction,
      payload: { kind: 'approval', subject: { kind: 'plan', plan: 'Read' } } } } };
    const cursors: Array<number | undefined> = [];
    sdk.threads.events.list = async (query) => {
      const after = 'afterSeq' in query ? query.afterSeq : undefined;
      cursors.push(after);
      if (after === 50) { return Array.from({ length: 100 }, (_, i) => ({ ...loose, seq: i + 51 })); }
      return [{ ...loose, seq: 151 }];
    };
    expect(await call({ op: 'interactions.list', chatId, afterSeq: 50 })).toMatchObject({
      interactions: [], throughSeq: 151, resolved: [{ decision: 'deny', part: { messageId: null, itemId: null, subject: 'plan' } }],
    });
    expect(cursors).toEqual([50, 150]);
    await expect(call({ op: 'interactions.list', chatId, afterSeq: -1 })).rejects.toThrow();
  });

  it('resumes the event history without hiding pending actions or offering resolving ones', async () => {
    const current = { ...nativeFields, payload: { ...payload, availableDecisions: ['allow_once', 'deny'] } };
    const { sdk, interactions, call } = setup(current);
    interactions.list.mockResolvedValue([current, { ...current, id: 'in-progress', status: 'resolving' }]);
    sdk.threads.events.list = async query => {
      expect(query).toMatchObject({ threadId, afterSeq: 42, types: ['system/interaction/lifecycle'] });
      return [];
    };
    const result = await call({ op: 'interactions.list', chatId, afterSeq: 42 });
    expect(interactions.list).toHaveBeenCalledWith({ threadId });
    expect(result).toMatchObject({ throughSeq: 42, interactions: [{ id: interactionId }], resolved: [] });
  });

  it('does not lose a pending approval when history is temporarily unavailable', async () => {
    const { sdk, call } = setup({ ...nativeFields, payload: { ...payload, availableDecisions: ['deny'] } });
    sdk.threads.events.list = async () => { throw new Error('Offline'); };
    expect(await call({ op: 'interactions.list', chatId })).toMatchObject({ interactions: [{ id: interactionId, decisions: ['deny'] }] });
  });
});

describe('BB chat controls', () => {
  it('uses the current native binding and sends only an explicitly advertised decision', async () => {
    const payload = { ...nativeFields, payload: { kind: 'approval',
      subject: { kind: 'file_change', itemId: 'item:exact', writeScope: '/disposable/marker' },
      availableDecisions: ['allow_once', 'allow_for_session', 'deny'],
    } };
    const { call, interactions } = setup(payload);
    const listed = await call({ op: 'interactions.list', chatId });
    expect(listed).toMatchObject({ kind: 'interactions',
      interactions: [{ id: interactionId, subject: 'file_change', decisions: ['allow_once', 'deny'],
        messageId: 'bb-turn:turn-exact', itemId: 'item:exact' }],
    });
    expect(await call({ op: 'interactions.resolve', chatId, interactionId, decision: 'deny' })).toEqual({ kind: 'ok' });
    expect(interactions.get).toHaveBeenCalledWith({ threadId, interactionId });
    expect(interactions.resolve).toHaveBeenCalledWith({ threadId, interactionId, resolution: { decision: 'deny' } });
    await expect(call({ op: 'interactions.resolve', chatId, interactionId, decision: 'allow_for_session' })).rejects.toThrow();
    interactions.get.mockResolvedValueOnce({ ...payload, threadId: 'thr-different' });
    await expect(call({ op: 'interactions.resolve', chatId, interactionId, decision: 'allow_once' })).rejects.toThrow();
    expect(interactions.resolve).toHaveBeenCalledTimes(1);
  });

  it('projects the actual command folder and access scopes without widening decisions', async () => {
    const payload = { ...nativeFields, payload: { kind: 'approval',
      subject: { kind: 'command', itemId: 'cmd', command: 'python count.py', cwd: '/reviews' },
      availableDecisions: ['allow_once', 'allow_for_session', 'deny'],
    } };
    const { call } = setup(payload);
    expect(await call({ op: 'interactions.list', chatId })).toMatchObject({ interactions: [{
      detail: 'python count.py', note: '/reviews', decisions: ['allow_once', 'deny'],
    }] });
    const grant = setup({ ...nativeFields, payload: { ...payload.payload, subject: {
      kind: 'permission_grant', itemId: 'read', toolName: 'Reader',
      permissions: { fileSystem: { read: ['/reviews'], write: [] }, network: null },
    } } });
    expect(await grant.call({ op: 'interactions.list', chatId })).toMatchObject({ interactions: [{
      detail: 'Read /reviews', note: 'Reader', decisions: ['deny'],
    }] });
  });

  it('validates submitted answers against current native choices', async () => {
    const { call, interactions } = setup({ ...nativeFields, payload: { kind: 'user_question', questions: [{
      id: 'choice', prompt: 'Pick an option', multiSelect: false, allowFreeText: false,
      options: [{ value: 'a', label: 'Choice A' }],
    }] } });
    const answer = { op: 'interactions.answer', chatId, interactionId };
    await expect(call({ ...answer, answers: [{ questionId: 'choice', selected: ['b'] }] })).rejects.toThrow();
    await call({ ...answer, answers: [{ questionId: 'choice', selected: ['a'] }] });
    expect(interactions.resolve).toHaveBeenCalledWith({ threadId, interactionId,
      resolution: { kind: 'user_answer', answers: { choice: { selected: ['a'] } } },
    });
  });

  it('preserves real zero usage but discards inferred context counts', async () => {
    const { call } = setup(null);
    expect(await call({ op: 'usage.get', chatId })).toEqual({ kind: 'usage', usage: {
      total: { input: 20, output: 7, cachedInput: 0, cacheReadInput: null, cacheWriteInput: null, reasoningOutput: null },
      last: { input: 9, output: 7, cachedInput: null, cacheReadInput: null, cacheWriteInput: null, reasoningOutput: 2 },
      context: null,
    } });
  });

  it('only toggles the curated SKAZ skill and reads SDK-listed instructions', async () => {
    const { call, setHumanizerEnabled } = setup(null);
    expect(await call({ op: 'skills.list', chatId })).toMatchObject({
      kind: 'skills', skills: [{ id: 'plugin-skill', enabled: false, command: null }, {
        id: 'native-skill', enabled: null, command: '/humanizer',
      }],
    });
    expect(await call({ op: 'skills.get', chatId, skillId: 'plugin-skill' })).toEqual({
      kind: 'skill', content: '# SKILL.md',
    });
    await expect(call({ op: 'skills.setEnabled', chatId, skillId: 'native-skill', enabled: true })).rejects.toThrow();
    await call({ op: 'skills.setEnabled', chatId, skillId: 'plugin-skill', enabled: true });
    expect(setHumanizerEnabled).toHaveBeenCalledExactlyOnceWith(true);
  });
});

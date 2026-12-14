import { describe, expect, it, vi } from 'vitest';
import { createBbCapabilities } from './interactions';
import type { BbCapabilitySdk } from './interactions';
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

function setup(payload: CapabilityValue) {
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
    getClient: () => sdk,
    async resolveBinding() { return { threadId, projectId: 'project', providerId, environmentId: null }; },
    product: { async list() { return []; }, async decide() {}, async undo() {} },
    skills: { async isHumanizerEnabled() { return false; }, setHumanizerEnabled },
  });
  return { sdk, interactions, call, setHumanizerEnabled };
}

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

import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizedInteraction, exactCommand, terminal } from './run.mjs';

const cwd = '/private/tmp/skaz-live-agent/Agent Workspace/Background';
const command = `/usr/bin/touch "${cwd}/skaz-bb-deny.marker"`;
const decision = 'deny';
const expected = { threadId: 'test-thread', provider: 'codex', cwd, command, decision };
const request = {
  id: 'request-id', status: 'pending', threadId: expected.threadId, turnId: 'turn-id',
  providerId: expected.provider,
  payload: { kind: 'approval', availableDecisions: ['deny'], subject: {
    kind: 'command', itemId: 'command-id', cwd, command, sessionGrant: null,
  } },
};

await test('recognizes the exact command and its reported shell envelopes', () => {
  assert.ok(exactCommand(command, command));
  assert.ok(exactCommand(`/bin/zsh -lc '${command}'`, command));
  assert.ok(exactCommand(`/usr/bin/bash -c ${JSON.stringify(command)}`, command));
  assert.ok(!exactCommand(command + ' extra-arg', command));
  assert.ok(!exactCommand(`/bin/zsh -lc '${command}' extra-arg`, command));
  assert.ok(!exactCommand(`/bin/zsh -lc '${command} && echo extra'`, command));
  assert.ok(!exactCommand(null, command));
});

await test('checks approval identity, action, confinement and an available decision', () => {
  assert.ok(authorizedInteraction(request, expected));
  for (const [field, value] of Object.entries({
    threadId: 'other-thread', turnId: '', id: '', providerId: 'acp-opencode', status: 'resolved',
  })) {
    assert.ok(!authorizedInteraction({ ...request, [field]: value }, expected));
  }
  for (const [field, value] of Object.entries({
    cwd: '/private/tmp/other', command: '/usr/bin/touch /private/tmp/other/mark',
    sessionGrant: { fileSystem: { read: [], write: ['/private/tmp/other'] } }, kind: 'tool_use',
  })) {
    assert.ok(!authorizedInteraction({
      ...request, payload: { ...request.payload, subject: { ...request.payload.subject, [field]: value } },
    }, expected));
  }
  assert.ok(!authorizedInteraction(request, { ...expected, decision: 'allow_once' }));
});


await test('terminal wait observes a startup rejection without waiting for another provider event', async () => {
  const calls = [];
  const id = 'test-thread';
  const afterSeq = 12;
  const sdk = { threads: {
    get(args) {
      calls.push('get');
      assert.equal(args.threadId, id);
      return Promise.resolve({ status: 'error' });
    },
    events: {
      wait(args) {
        calls.push('wait');
        assert.equal(args.threadId, id);
        assert.equal(args.afterSeq, afterSeq);
        return Promise.resolve(null);
      },
      list(args) {
        calls.push('list');
        assert.equal(args.threadId, id);
        assert.equal(args.afterSeq, afterSeq);
        assert.deepEqual(args.types, ['client/turn/rejected', 'turn/input/accepted']);
        return Promise.resolve([{ type: 'client/turn/rejected' }]);
      },
    },
  } };
  await assert.rejects(terminal(sdk, id, undefined, afterSeq), { message: 'PROVIDER_STARTUP_REJECTED' });
  assert.deepEqual(calls, ['wait', 'get', 'list']);
});

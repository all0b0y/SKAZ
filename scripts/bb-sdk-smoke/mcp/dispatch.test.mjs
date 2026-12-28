import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import plugin from '../../../integrations/bb-plugin-skaz/server.mjs';

function packetHash(receipt, question, release, prefix = '') {
  const visible = createHash('sha256').update(question).digest('hex');
  const prepared = createHash('sha256').update(prefix).digest('hex');
  return createHash('sha256').update(JSON.stringify([receipt.toLowerCase(), visible, prepared, release])).digest('hex');
}

await test('BB dispatch selects the actual receipt; the extra credential never reaches the model', async (t) => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'skaz-dispatch-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const folder = join(dataDir, 'skaz-mcp-grants');
  fs.mkdirSync(folder, { mode: 0o700 });
  const name = createHash('sha256').update('thread').digest('hex');
  const file = join(folder, `${name}.json`);
  const grant = 'g'.repeat(43), dispatchKey = 'd'.repeat(43);
  const record = { threadId: 'thread', projectId: 'project', hostId: 'host', providerId: 'codex',
    port: 8765, expiresAtMs: Date.now() + 60_000, grant, dispatchKey };
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  if (process.platform === 'win32') {
    // Exercise the POSIX-only plugin's dispatch logic on Windows with a private-owner fixture.
    const stat = fs.lstatSync, fstat = fs.fstatSync;
    process.getuid = () => 1;
    t.mock.method(fs, 'lstatSync', (path) => path === folder
      ? Object.assign(stat(path), { mode: fs.constants.S_IFDIR | 0o700, uid: 1 }) : stat(path));
    t.mock.method(fs, 'fstatSync', (fd) => Object.assign(fstat(fd), { mode: fs.constants.S_IFREG | 0o600, uid: 1 }));
    syncBuiltinESMExports();
    t.after(() => { delete process.getuid; t.mock.restoreAll(); syncBuiltinESMExports(); });
  }
  let dispatch, servers;
  plugin({
    server: { experimental_dataDir: dataDir },
    experimental_hooks: { on(name, callback) { assert.equal(name, 'message.dispatch'); dispatch = callback; } },
    agents: { configure() {}, experimental_contributeMcpServers(callback) { servers = callback; } },
  });
  const context = { thread: { id: 'thread' }, project: { id: 'project' }, host: { id: 'host' },
    requestedExecution: { providerId: 'codex' } };
  const request = randomUUID();
  const text = 'SKAZ transport receipt ' + request;
  const call = (visibility) => dispatch({ ...context, input: { blocks: [{ type: 'text', visibility, text }] } });
  const http = t.mock.method(globalThis, 'fetch', async () => ({ status: 204 }));
  assert.equal((await call('visible')).action, 'proceed');
  assert.equal(http.mock.callCount(), 0);
  assert.equal((await call('agent-only')).action, 'proceed');
  const [url, options] = http.mock.calls[0].arguments;
  assert.equal(url, `http://127.0.0.1:8765/kb/mcp/bb/thread/dispatch/${request}`);
  assert.equal(options.headers['X-SKAZ-Dispatch-Key'], dispatchKey);
  assert.equal(options.headers.Authorization, `Bearer ${grant}`);
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers['X-SKAZ-Profile-Hash'], createHash('sha256').update('').digest('hex'));
  const section = {type:'text', text:'SKAZ context', visibility:'agent-only',
    mentions:[{start:0,end:12,resource:{kind:'section',sectionId:'skaz-dispatch:'+request,label:'SKAZ context'}}]};
  const invoke = (...blocks) => dispatch({...context,input:{blocks}});
  assert.equal((await invoke(section)).action, 'proceed');
  assert.ok(http.mock.calls.at(-1).arguments[0].endsWith('/dispatch/' + request));
  assert.equal((await invoke(section,section)).action, 'reject');
  assert.equal((await invoke({...section,mentions:[]})).action, 'reject');
  assert.equal((await invoke({...section,visibility:undefined})).action, 'proceed');
  assert.equal(http.mock.callCount(), 2);
  const me = '<skaz_me_turn>\nPrivate synthetic text.\n</skaz_me_turn>';
  http.mock.mockImplementation(async () => ({ status: 409 }));
  const stale = await dispatch({ ...context, input: { blocks: [
    { type: 'text', visibility: 'agent-only', text },
    { type: 'text', visibility: 'visible', text: me },
    { type: 'text', visibility: 'agent-only', text: 'Header\n' + me + '\nTrailer' },
  ] } });
  assert.equal(stale.action, 'reject');
  const [, staleOptions] = http.mock.calls.at(-1).arguments;
  assert.equal(staleOptions.headers['X-SKAZ-Profile-Hash'], packetHash(request, me, 'Header\n' + me + '\nTrailer'));
  assert.ok(!JSON.stringify(staleOptions).includes('Private synthetic text.'));
  http.mock.mockImplementation(async () => ({ status: 409, json: async () => ({detail:'BB_ACCOUNT_CHANGED'}) }));
  const switched = await invoke(section);
  assert.equal(switched.action, 'reject');
  assert.match(switched.message, /account/i);
  assert.ok(!switched.message.includes('BB_ACCOUNT_CHANGED'));
  const exposed = servers({ ...context, provider: { id: 'codex' } });
  assert.deepEqual(exposed[0].headers, { Authorization: `Bearer ${grant}` });
  assert.ok(!JSON.stringify(exposed).includes(dispatchKey));
  http.mock.mockImplementation(async () => ({ status: 401 }));
  assert.equal((await call('agent-only')).action, 'wait');
  // Uppercase UUIDs normalize to lowercase before dispatching; malformed prefixed receipts fail closed.
  http.mock.mockImplementation(async () => ({ status: 204 }));
  const upper = request.toUpperCase();
  const upperRes = await dispatch({
    ...context,
    input: { blocks: [{ type: 'text', visibility: 'agent-only', text: 'SKAZ transport receipt ' + upper }] },
  });
  assert.equal(upperRes.action, 'proceed');
  const [upperUrl] = http.mock.calls.at(-1).arguments;
  assert.equal(upperUrl, `http://127.0.0.1:8765/kb/mcp/bb/thread/dispatch/${request}`);
  const malformedRes = await dispatch({
    ...context,
    input: { blocks: [{ type: 'text', visibility: 'agent-only', text: 'SKAZ transport receipt not-a-uuid' }] },
  });
  assert.equal(malformedRes.action, 'wait');

  await t.test('queued profiles are released once, after rechecking revocations and legacy drafts', async () => {
    const marker = { type: 'text', visibility: 'agent-only', text: 'SKAZ deferred profile ' + request };
    const receipt = { ...marker, text };
    const visible = { type: 'text', text: 'Question' };
    const rules = '<reply_check>rules</reply_check>';
    const row = { id: 'queue-id', threadId: 'thread', content: [visible, receipt, marker],
      editable: true, sendAt: null, updatedAt: 1, waitingOn: {kind: 'plugin', pluginId: 'skaz'} };
    const fact = '<skaz_memory_turn>\nЯблоко\r\nЕсть перекус.\n</skaz_memory_turn>';
    let recheck, releases = 0, profile = me, memory = fact, legacy = false, prefix = '';
    const release = () => [memory, profile, rules].filter(Boolean).join('\n\n');
    const sdk = { threads: { queuedMessages: {
      list: async () => [row],
      async update(options) {
        assert.equal(options.expectedUpdatedAt, row.updatedAt);
        assert.equal(options.queuedMessageId, row.id);
        assert.equal(options.threadId, row.threadId);
        row.content = options.input;
        row.updatedAt++;
        return row;
      },
    } } };
    plugin({ pluginId: 'skaz', server: { experimental_dataDir: dataDir }, sdk,
      experimental_hooks: { on(_name, callback) { dispatch = callback; },
        async recheck() { recheck?.(); } },
      agents: { configure() {}, experimental_contributeMcpServers() {} },
    });
    http.mock.mockImplementation(async (url, {headers}) => {
      assert.equal(headers['X-SKAZ-Dispatch-Key'], dispatchKey);
      if (url.endsWith('/profile/' + request)) {
        releases++;
        if (legacy) { return {status: 409, json: async () => ({detail:'BB_RECOMPOSE_REQUIRED'})}; }
        return { status: 200, json: async () => ({text: release()}) };
      }
      assert.ok(url.endsWith('/dispatch/' + request));
      if (legacy) { return {status: 409, json: async () => ({detail:'BB_RECOMPOSE_REQUIRED'})}; }
      const verified = headers['X-SKAZ-Profile-Hash'] === packetHash(request, visible.text, release(), prefix);
      return {status: verified ? 204 : 409, json: async () => ({ detail: 'BB_ME_CHANGED' })};
    });
    const submit = (status = 'idle') => dispatch({ ...context, thread:{...context.thread, status},
      queuedMessages:[{...row, editable:false}], input:{blocks:row.content} });
    const refresh = async (status = 'idle') => {
      let timer;
      const changed = new Promise((resolve, reject) => {
        recheck = resolve;
        timer = setTimeout(() => reject(new Error('Queue was not refreshed')), 1500);
      });
      try {
        assert.equal((await submit(status)).action, 'wait');
        await changed;
      } finally { clearTimeout(timer); }
    };
    assert.equal((await submit('active')).action, 'wait');
    assert.equal(releases, 0);
    await refresh();
    assert.ok(row.content.at(-1).text.includes(me));
    assert.ok(row.content.at(-1).text.includes(fact));
    assert.equal((await submit()).action, 'proceed');
    memory = '';
    await refresh();
    assert.ok(!JSON.stringify(row.content).includes('Яблоко'));
    assert.ok(row.content.at(-1).text.includes(me));
    assert.equal((await submit()).action, 'proceed');
    profile = '';
    await refresh();
    assert.ok(!JSON.stringify(row.content).includes('Private synthetic'));
    assert.equal((await submit()).action, 'proceed');
    assert.equal(releases, 3);
    // A stale context can hold SQLite in the body or in the same slot as Me.
    // The server cannot verify either legacy layout. Preserve the question for recompose.
    legacy = true;
    for (const old of [
      [{...marker, text: 'Sources\n\n' + fact + '\n\n' + me + '\n\n' + rules}],
      [{...marker, text: 'Sources\n\n' + fact}, marker],
    ]) {
      row.content = [visible, receipt, ...old];
      const before = row.updatedAt;
      assert.equal((await submit()).action, 'reject');
      assert.equal(row.updatedAt, before);
      assert.equal(row.content[0].text, 'Question');
    }
    legacy = false;
    // Quoted delimiters in visible user input must not be interpreted as memory.
    visible.text = 'Quote: ' + fact;
    prefix = 'Sources';
    row.content = [visible, receipt, {...marker, text: prefix}, marker];
    await refresh();
    assert.equal(row.content[0].text, visible.text);
    assert.equal(row.content[2].text, 'Sources');
    assert.equal(row.content.at(-1).text, rules);
    assert.equal((await submit()).action, 'proceed');
    const original = row.content[2].text;
    row.content[2].text += fact;
    assert.notEqual((await submit()).action, 'proceed');
    row.content[2].text = original;

    // An explicit Send now or edit wins the race between the hook's wait and the SDK lookup.
    row.content = [visible, receipt, marker];
    const previous = row.updatedAt;
    let lookedUp;
    const listed = new Promise(resolve => { lookedUp = resolve; });
    sdk.threads.queuedMessages.list = async () => {
      row.content = [visible, receipt, {...marker, text: 'manual release'}];
      lookedUp();
      return [row];
    };
    assert.equal((await submit()).action, 'wait');
    await listed;
    await new Promise(resolve => { setImmediate(resolve); });
    assert.equal(row.updatedAt, previous);
    assert.equal(row.content.at(-1).text, 'manual release');
  });
});

await test('BB configure forwards session instructions to all providers and appends Hermes tool-name hint', (t) => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'skaz-configure-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const folder = join(dataDir, 'skaz-mcp-grants');
  fs.mkdirSync(folder, { mode: 0o700 });
  const name = createHash('sha256').update('thread-1').digest('hex');
  const file = join(folder, `${name}.json`);
  const grant = 'g'.repeat(43), dispatchKey = 'd'.repeat(43);
  const write = (providerId, instructions) => {
    const record = { threadId: 'thread-1', projectId: 'project', hostId: 'host', providerId,
      port: 8765, expiresAtMs: Date.now() + 60_000, grant, dispatchKey, instructions };
    fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  };
  if (process.platform === 'win32') {
    const stat = fs.lstatSync, fstat = fs.fstatSync;
    process.getuid = () => 1;
    t.mock.method(fs, 'lstatSync', (path) => path === folder
      ? Object.assign(stat(path), { mode: fs.constants.S_IFDIR | 0o700, uid: 1 }) : stat(path));
    t.mock.method(fs, 'fstatSync', (fd) => Object.assign(fstat(fd), { mode: fs.constants.S_IFREG | 0o600, uid: 1 }));
    syncBuiltinESMExports();
    t.after(() => { delete process.getuid; t.mock.restoreAll(); syncBuiltinESMExports(); });
  }
  let configure;
  plugin({
    server: { experimental_dataDir: dataDir },
    experimental_hooks: { on() {} },
    agents: { configure(callback) { configure = callback; }, experimental_contributeMcpServers() {} },
  });
  const base = { thread: { id: 'thread-1' }, project: { id: 'project' }, host: { id: 'host' } };
  write('codex', '<role>SKAZ rules</role>');
  assert.equal(configure({ ...base, provider: { id: 'codex' } }).instructions, '<role>SKAZ rules</role>');
  write('acp-opencode', '<role>SKAZ rules</role>');
  assert.equal(configure({ ...base, provider: { id: 'acp-opencode' } }).instructions, '<role>SKAZ rules</role>');
  write('acp-hermes-agent', '<role>SKAZ rules</role>');
  const hermes = configure({ ...base, provider: { id: 'acp-hermes-agent' } }).instructions;
  assert.ok(hermes.startsWith('<role>SKAZ rules</role>\n\nUse the SKAZ MCP server'));
});

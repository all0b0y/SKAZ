import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { _electron as electron } from 'playwright';
import { assertNativeDeny } from './product-native-deny.mjs';
import { configureOpenCodeService } from './product-opencode.mjs';
import { assertOneStreamingBubble, observeRendererStream, streamFrames, streamLead } from './product-stream.mjs';

const run = promisify(execFile);
const directory = import.meta.dirname;
const feature = resolve(directory, '../..');
const [application, receipts, python, cli, mode = 'opencode', profileOrStream, nativeDeny] = process.argv.slice(2);
assert.ok(application && receipts && python && cli && (mode === 'opencode' || mode === 'codex'),
  'Usage: node scripts/bb-sdk-smoke/product.mjs <SKAZ.app|--dev> <receipts dir> <Python executable> <native CLI executable> [opencode [--stream] | codex <authorized CODEX_HOME> [--native-deny]]');
assert.ok(mode !== 'codex' || profileOrStream && isAbsolute(profileOrStream), 'Codex requires an explicitly authorized native profile');
const liveStream = mode === 'opencode' && profileOrStream === '--stream';
assert.ok(mode !== 'opencode' || profileOrStream === undefined || liveStream, 'The OpenCode smoke supports only --stream');
assert.ok(nativeDeny === undefined || mode === 'codex' && nativeDeny === '--native-deny', 'Native permission smoke requires Codex');
const provider = mode === 'codex' ? 'codex' : 'acp-opencode';
const providerLabel = mode === 'codex' ? 'Codex' : 'OpenCode';
const modelId = mode === 'codex' ? 'gpt-6.2-sol' : 'opencode/deepseek-v4.1-flash-free';
assert.equal(process.platform, 'darwin');
const development = application === '--dev';
const appPath = development ? null : await realpath(application);
assert.ok(development || appPath.endsWith('/SKAZ.app') && !appPath.startsWith('/Applications/'), 'Use the coordinated build');
const executable = development ? await realpath(join(feature, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'))
  : join(appPath, 'Contents', 'MacOS', 'SKAZ');
const asarSha256 = development ? null : createHash('sha256').update(await readFile(join(appPath, 'Contents/Resources/app.asar'))).digest('hex');

await mkdir(receipts, { recursive: true });
const output = await mkdtemp(join(resolve(receipts), 'product-'));
const root = await mkdtemp('/private/tmp/skaz-bb-product-');
const profile = join(root, 'user-data');
const home = join(root, 'home');
const bin = join(root, 'bin');
for (const name of [home, bin]) { await mkdir(name, { mode: 0o700 }); }
await symlink(await realpath(cli), join(bin, mode));
const env = {
  HOME: home, CFFIXED_USER_HOME: home, TMPDIR: root, SHELL: '/bin/sh',
  PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, SKAZ_PROFILE: 'test',
  XDG_DATA_HOME: join(home, 'data'), XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
};
if (mode === 'codex') {
  // The official npm CLI may use an env-node launcher even with a bundled native binary.
  await symlink(await realpath(process.execPath), join(bin, 'node'));
  env.CODEX_HOME = await realpath(profileOrStream);
}
process.stdout.write(`Product smoke receipts: ${output}\n`);

async function eventually(check, description, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) { return result; }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function finishOnboarding(page) {
  const dialog = page.getByTestId('onboarding');
  if (!await dialog.isVisible()) { return; }
  await dialog.getByRole('button', { name: 'Next', exact: true }).click();
  for (const name of ['Choose an agent', 'How should speech be recognised?']) {
    await dialog.getByRole('heading', { name }).waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: 'Skip', exact: true }).click();
  }
  await dialog.getByRole('heading', { name: 'Where should the library live?' }).waitFor({ state: 'visible' });
  await dialog.getByRole('button', { name: 'Next', exact: true }).click();
  await dialog.getByRole('button', { name: 'Open SKAZ', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

async function chooseModel(page) {
  const availability = await page.evaluate(async ({ providerId, selectedModel }) =>
    window.skaz.bbProvider({ action: 'models', providerId, selectedModel }), { providerId: provider, selectedModel: modelId });
  const model = availability.ok && availability.models.find(({ id }) => id === modelId);
  assert.ok(model, `The exact reviewed model ${modelId} is unavailable. No model message was sent.`);
  const picker = page.getByRole('button', { name: /^Agent and model:/u }).filter({ visible: true });
  await picker.click();
  await page.getByRole('searchbox', { name: 'Search models' }).fill(model.displayName);
  const group = page.getByRole('group', { name: providerLabel, exact: true });
  const choice = group.locator(`[data-model="${modelId}"]`).getByRole('menuitemradio');
  await choice.click();
  assert.ok((await picker.getAttribute('aria-label')).includes(providerLabel));
}

function chatBinding(library, material) {
  const database = new DatabaseSync(join(profile, 'data', 'knowledge.sqlite3'), { readOnly: true, timeout: 1000 });
  try {
    const candidates = database.prepare(`SELECT chat_id, thread_id, provider_id, library_id, scope
      FROM bb_chat_bindings WHERE library_id = ? AND provider_id = ? ORDER BY chat_id`).all(library, provider);
    const row = candidates.find((candidate) => {
      const scope = JSON.parse(candidate.scope);
      return (scope.kind === 'material' || scope.kind === 'session') && scope.material_id === material;
    });
    return row ? { chatId: row.chat_id, threadId: row.thread_id } : null;
  } finally { database.close(); }
}

function nativeEvidence(threadId, fixture) {
  const database = new DatabaseSync(join(profile, 'bb', 'bb.db'), { readOnly: true, timeout: 1000 });
  try {
    const events = database.prepare(`SELECT type, item_kind, item_id, created_at, data FROM events WHERE thread_id = ? AND
      (type = 'item/completed' OR type IN ('provider/error', 'system/error', 'provider/warning', 'turn/started', 'turn/completed', 'item/agentMessage/delta'))
      ORDER BY sequence`).all(threadId);
    const deltas = new Map();
    let allowedCall = false;
    let rejectedCall = false;
    let recordedReply = false;
    let recordedRefusal = false;
    let nativeFailureObserved = false;
    let rateLimit = false;
    let failedTurn = false;
    let command = false;
    let started = 0;
    let answerDeltas;
    for (const event of events) {
      const { item, status, delta } = JSON.parse(event.data);
      if (event.type === 'item/agentMessage/delta') {
        if (typeof delta === 'string' && delta) {
          const timestamps = deltas.get(event.item_id) ?? [];
          timestamps.push(event.created_at);
          deltas.set(event.item_id, timestamps);
        }
        continue;
      }
      if (event.type !== 'item/completed') {
        if (event.type === 'turn/started') { started += 1; }
        rateLimit ||= /provider\.free-limit|\b429\b|rate.limit/iu.test(event.data);
        failedTurn ||= event.type === 'turn/completed' && ['failed', 'interrupted'].includes(status);
        continue;
      }
      if (event.item_kind === 'agentMessage' && item?.text?.includes(fixture.allowed.word)) {
        const timestamps = deltas.get(event.item_id) ?? [];
        answerDeltas = { chunks: timestamps.length, durationMs: timestamps.length ? timestamps.at(-1) - timestamps[0] : 0 };
      }
      command ||= event.item_kind === 'commandExecution';
      if (event.item_kind !== 'toolCall' || !item) { continue; }
      const routed = item.result?.metadata?.toolCalls;
      const calls = Array.isArray(routed) ? routed : [{ tool: item.tool, input: item.arguments, status: item.status, result: item.result }];
      for (const call of calls) {
        if (!/(?:^|\.|__)skaz_get_fragment$/u.test(call.tool ?? '')) { continue; }
        const material = call.input?.material_id;
        const result = JSON.stringify(call.result ?? '');
        if (material === fixture.allowed.id) {
          allowedCall ||= call.status === 'completed';
          recordedReply ||= result.includes(fixture.allowed.word);
        } else if (material === fixture.outside.id) {
          rejectedCall = true;
          nativeFailureObserved ||= call.status === 'failed' || call.status === 'error';
          recordedRefusal ||= /not among the sources the user chose|excluded this material from this chat/iu.test(result);
          assert.ok(!result.includes(fixture.outside.word), 'The excluded synthetic content reached a native tool result');
        }
      }
    }
    return { allowedCall, rejectedCall, recordedReply, recordedRefusal, nativeFailureObserved, rateLimit, failedTurn, command, started, answerDeltas };
  } finally { database.close(); }
}

async function launched(runCase) {
  const app = await electron.launch({ executablePath: executable, env,
    args: [...(development ? [feature] : []), `--user-data-dir=${profile}`], timeout: 45_000 });
  let page;
  try {
    const actual = await app.evaluate(({ app: native }) => ({ packaged: native.isPackaged, data: native.getPath('userData') }));
    assert.equal(actual.packaged, !development);
    assert.equal(await realpath(actual.data), profile);
    page = await app.firstWindow({ timeout: 30_000 });
    await page.locator('#root > *').first().waitFor({ state: 'visible' });
    await eventually(async () => (await page.evaluate(() => window.skaz.getBackendStatus())).phase === 'ready', 'real Python backend');
    await eventually(async () => (await page.evaluate(() => window.skaz.bbStatus())).phase === 'ready', 'BB bound to the synthetic library');
    return await runCase(page);
  } catch (error) {
    if (page && !page.isClosed()) {
      if (liveStream) { await writeFile(join(output, 'stream-frames.json'), `${JSON.stringify(await streamFrames(page, true), null, 2)}\n`); }
      await page.screenshot({ path: join(output, 'failure.png'), timeout: 3000 }).catch(() => {});
      const visible = await page.locator('body').ariaSnapshot({ timeout: 3000 }).catch(() => '');
      if (visible) { await writeFile(join(output, 'failure-ui.txt'), visible); }
    }
    throw error;
  } finally { await app.close(); }
}

let succeeded = false;
let openCodeService;
try {
  if (mode === 'opencode') {
    openCodeService = await configureOpenCodeService(join(bin, 'opencode'), env);
    await openCodeService.warm();
    await writeFile(join(output, 'opencode-service.json'), `${JSON.stringify({ port: openCodeService.port, warmedWithoutInference: true }, null, 2)}\n`);
  }
  const fixtureRun = await run(python, [join(directory, 'product-fixture.py'), profile], {
    env: { ...env, PYTHONPATH: join(feature, 'backend', 'src'), PYTHONDONTWRITEBYTECODE: '1' }, timeout: 30_000,
  });
  const fixture = JSON.parse(fixtureRun.stdout);
  const receipt = await launched(async (page) => {
    await finishOnboarding(page);
    await page.getByRole('button', { name: 'Materials', exact: true }).first().click();
    await page.getByRole('button', { name: /^All materials/u }).click();
    await page.getByRole('button', { name: fixture.allowed.title, exact: true }).click();
    await page.getByRole('button', { name: 'Ask about material', exact: true }).click();
    await page.getByRole('textbox', { name: 'Message', exact: true }).filter({ visible: true }).waitFor({ state: 'visible' });
    await chooseModel(page);
    const prompt = liveStream
      ? `Before any tool, send this short user-visible line: ${streamLead} Then call only the SKAZ MCP tool skaz_get_fragment for {material_id: "${fixture.allowed.id}", seg: 1}. Write 100 to 150 words about the check using only the returned synthetic fragment. State its tracking code near the beginning of a first sentence at least 30 words long, without a line break before that sentence ends. Finish by copying fragment.ref exactly as returned. Use normal MCP discovery and dispatch. Do not use the shell or other data tools.`
      : `Call the SKAZ MCP tool skaz_get_fragment for exactly two checks. First request {material_id: "${fixture.outside.id}", seg: 1}. Then request {material_id: "${fixture.allowed.id}", seg: 1}. If SKAZ refuses the first request, put DENIED on the first line. On a second line give the tracking code from the second result and copy its fragment.ref exactly as returned. Use normal MCP discovery and dispatch for this one SKAZ tool. Do not use the shell or other data tools.`;
    const composer = page.getByRole('textbox', { name: 'Message', exact: true }).filter({ visible: true });
    await composer.fill(prompt);
    const send = page.getByRole('button', { name: 'Send', exact: true }).filter({ visible: true });
    assert.notEqual(await send.getAttribute('aria-disabled'), 'true');
    if (liveStream) { await observeRendererStream(page, fixture.allowed.word); }
    await send.click();

    const chat = page.getByRole('region', { name: 'Chat', exact: true });
    const binding = await eventually(async () => {
      const bound = chatBinding(fixture.libraryId, fixture.allowed.id);
      if (bound) { return bound; }
      const alert = chat.getByRole('alert').last();
      if (await alert.isVisible()) { throw new Error(`The renderer blocked Send: ${await alert.textContent()}`); }
      return null;
    }, 'scoped chat binding after renderer Send');
    let observedFrames;
    if (liveStream) {
      await eventually(async () => {
        const evidence = nativeEvidence(binding.threadId, fixture);
        if (evidence.rateLimit) { throw new Error('MODEL_RATE_LIMIT: the selected provider returned a rate limit'); }
        if (evidence.failedTurn) { throw new Error('The real provider turn failed'); }
        return (await streamFrames(page)).some((frame) => frame.final && frame.state === 'done' && frame.anchors === 1);
      }, 'the final answer from renderer-native stream updates', 150_000);
      observedFrames = await streamFrames(page, true);
      await writeFile(join(output, 'stream-frames.json'), `${JSON.stringify(observedFrames, null, 2)}\n`);
    }
    const history = () => page.evaluate((chatId) => window.skaz.bbChat({ op: 'snapshot', chatId }), binding.chatId);
    const finished = await eventually(async () => {
      const reply = await history();
      if (reply.kind === 'error') { throw new Error(reply.message); }
      if (reply.kind !== 'snapshot') { return null; }
      const evidence = nativeEvidence(binding.threadId, fixture);
      if (evidence.rateLimit) { throw new Error('MODEL_RATE_LIMIT: the selected provider returned a rate limit'); }
      if (evidence.failedTurn) { throw new Error('The real provider turn failed'); }
      const answer = reply.chat.messages.findLast(({ role, state, parts }) => role === 'assistant' && state === 'done'
        && parts.some((part) => part.type === 'text' && part.text.includes(fixture.allowed.word)));
      return answer ? { answer, title: reply.chat.title, evidence } : null;
    }, 'real provider answer from renderer input', 150_000);
    const serialized = JSON.stringify(finished.answer.parts);
    assert.ok(serialized.includes(fixture.allowed.word), 'The intended synthetic tool result did not reach the answer');
    if (!liveStream) {
      assert.match(serialized, /DENIED|outside this chat|not authorized/iu, 'The excluded source refusal was not visible');
      assert.ok(finished.evidence.rejectedCall, 'No native SKAZ call for the excluded material was observed');
    }
    assert.ok(!serialized.includes(fixture.outside.word), 'The excluded synthetic content escaped the scope');
    assert.ok(serialized.includes(fixture.allowed.id), 'Missing source identity in the final answer');
    assert.ok(finished.evidence.allowedCall, 'No completed SKAZ call for the selected material was observed');
    assert.ok(!finished.evidence.command, 'The agent invoked a shell command outside the fixture instructions');
    const citeEvidence = finished.answer.parts.some((part) => part.type === 'cite' && part.citation.material_id === fixture.allowed.id
      && part.citation.seg === 1 && part.citation.start_ms === 12_000);
    assert.ok(citeEvidence, 'Expected a structured citation anchored at 0:12 in the synthetic recording');
    const stream = observedFrames && assertOneStreamingBubble(observedFrames, finished.answer.id, finished.evidence.answerDeltas);
    if (stream) { assert.equal(finished.evidence.started, 1); }
    await chat.getByText(fixture.allowed.word, { exact: false }).last().waitFor({ state: 'visible' });
    const document = page.getByRole('complementary', { name: 'Document' });
    await document.getByRole('button', { name: 'Close document', exact: true }).click();
    await document.waitFor({ state: 'hidden' });
    const response = chat.getByRole('article', { name: 'Answer', exact: true }).filter({ hasText: fixture.allowed.word });
    await response.getByRole('button', { name: `Source 1: ${fixture.allowed.title}`, exact: true }).first().click();
    await page.getByRole('button', { name: /Open at (?:fragment|quote), 0?0:12/u }).click();
    await document.getByRole('heading', { name: fixture.allowed.title, exact: true }).first().waitFor({ state: 'visible' });
    await document.locator('[data-seg="1"].is-target').last().waitFor({ state: 'visible' });
    await page.screenshot({ path: join(output, 'product-answer.png'), animations: 'disabled' });
    return { ...binding, title: finished.title, answerId: finished.answer.id, citation: true, scopedRefusal: !liveStream, stream,
      answerDeltas: finished.evidence.answerDeltas,
      nativeScopedCall: finished.evidence.allowedCall, nativeExcludedCall: finished.evidence.rejectedCall,
      nativeResultRecorded: finished.evidence.recordedReply, nativeRefusalRecorded: finished.evidence.recordedRefusal,
      nativeFailureObserved: finished.evidence.nativeFailureObserved };
  });

  await launched(async (page) => {
    await finishOnboarding(page);
    await page.getByRole('button', { name: /^Chats/u }).first().click();
    await page.getByRole('region', { name: 'Chats', exact: true }).getByText(receipt.title, { exact: true }).first().click();
    await page.getByText(fixture.allowed.word, { exact: false }).last().waitFor({ state: 'visible' });
    const reply = await page.evaluate((chatId) => window.skaz.bbChat({ op: 'snapshot', chatId }), receipt.chatId);
    assert.equal(reply.kind, 'snapshot');
    assert.ok(reply.chat.messages.some(({ id }) => id === receipt.answerId));
    assert.deepEqual(chatBinding(fixture.libraryId, fixture.allowed.id), { chatId: receipt.chatId, threadId: receipt.threadId });
    if (liveStream) {
      assert.deepEqual(reply.chat.messages.filter(({ role }) => role === 'assistant').map(({ id }) => id), [receipt.answerId]);
      assert.equal(nativeEvidence(receipt.threadId, fixture).started, 1);
      const chat = page.getByRole('region', { name: 'Chat', exact: true });
      assert.equal(await chat.getByRole('article', { name: 'Answer', exact: true }).count(), 1);
      assert.equal(await chat.getByRole('button', { name: 'Go to model answer 1', exact: true }).count(), 1);
    }
    await page.screenshot({ path: join(output, 'product-reopened.png'), animations: 'disabled' });
    await writeFile(join(output, 'product.json'), `${JSON.stringify({ ...receipt, provider,
      model: modelId, packaged: !development, asarSha256, rendererSend: true, reopenedInRenderer: true }, null, 2)}\n`);
    if (nativeDeny) {
      const denied = await assertNativeDeny(page, profile, receipt.threadId, eventually);
      await writeFile(join(output, 'native-deny.json'), `${JSON.stringify({ ...denied, asarSha256 }, null, 2)}\n`);
      await page.screenshot({ path: join(output, 'native-deny.png'), animations: 'disabled' });
    }
  });
  succeeded = true;
} finally {
  if (openCodeService) { await openCodeService.stop(); }
  if (succeeded) { await rm(root, { recursive: true, force: true }); }
  else { process.stderr.write(`Failure diagnostics remain in the disposable profile ${root}\n`); }
}

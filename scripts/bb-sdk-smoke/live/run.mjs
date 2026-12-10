import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const VERSION = '0.51.1-nightly.48446888482.1';
const RELEASE_PROVIDERS = new Map([
  ['codex', 'provider-codex'],
  ['acp-hermes-agent', 'provider-acp'],
  ['acp-opencode', 'provider-acp'],
]);
const MCP_PLUGIN = 'skaz-mcp-spike';
const RECONNECT_FILE = 'skaz-live-reconnect.json';
const OPEN_CODE_FREE = 'opencode/deepseek-v4.1-flash-free';
const dir = import.meta.dirname;
const timeoutMs = 90_000;

class ProbeError extends Error {}
function requireCondition(condition, reason) {
  if (!condition) {
    throw new ProbeError(reason);
  }
}
function evidence(fields) {
  process.stdout.write(JSON.stringify(fields) + '\n');
}
function errorCode(error) {
  if (error instanceof ProbeError) {
    return error.message;
  }
  if (typeof error?.status === 'number') {
    return 'SDK_HTTP_' + error.status;
  }
  return 'UNEXPECTED_ERROR';
}
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

function options() {
  const { values } = parseArgs({ options: {
    provider: { type: 'string' }, model: { type: 'string' },
    preflight: { type: 'boolean' }, live: { type: 'boolean' },
    approvals: { type: 'boolean' }, phase: { type: 'string', multiple: true },
    'reconnect-stage': { type: 'string' },
  } });
  requireCondition(RELEASE_PROVIDERS.has(values.provider), 'INVALID_PROVIDER');
  requireCondition(/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(values.model ?? ''), 'INVALID_MODEL');
  requireCondition(Boolean(values.live) !== Boolean(values.preflight), 'SELECT_LIVE_OR_PREFLIGHT');
  requireCondition((!values.approvals && !values.phase?.length) || values.live, 'PHASES_REQUIRE_LIVE');
  const phases = values.phase ?? (values.approvals ? ['citation', 'deny', 'allow_once'] : ['citation']);
  requireCondition(phases.length === new Set(phases).size &&
    phases.every((phase) => phase === 'citation' ||
      (values.approvals && (phase === 'deny' || phase === 'allow_once'))), 'INVALID_PHASE_SELECTION');
  const reconnectStage = values['reconnect-stage'];
  requireCondition(reconnectStage === undefined || (
    (reconnectStage === 'initial' || reconnectStage === 'resume') && values.live && !values.approvals &&
    values.provider === 'acp-opencode' && values.model === OPEN_CODE_FREE
  ), 'INVALID_RECONNECT_STAGE');
  return {
    ...values,
    phases: ['citation', 'deny', 'allow_once'].filter((phase) => phases.includes(phase)),
    reconnectStage,
  };
}

async function connect() {
  const origin = new URL(process.env.BB_SERVER_URL ?? 'about:blank');
  requireCondition(/^http:\/\/127\.0\.0\.1:\d+\/$/.test(origin.href) && origin.port !== '38886',
    'EXPECTED_ISOLATED_LOOPBACK');
  requireCondition(isAbsolute(process.env.BB_DATA_DIR ?? '') &&
    isAbsolute(process.env.SKAZ_BB_SDK_FILE ?? ''), 'EXPLICIT_PATHS_REQUIRED');
  const dataDir = await realpath(process.env.BB_DATA_DIR);
  const tempRoots = await Promise.all([realpath(tmpdir()), realpath('/tmp')]);
  requireCondition(tempRoots.some((root) => {
    const child = relative(root, dataDir);
    return child && !child.startsWith('..') && !isAbsolute(child);
  }), 'EXPECTED_DISPOSABLE_DATA_DIR');
  const sdkFile = await realpath(process.env.SKAZ_BB_SDK_FILE);
  const pkg = await readJson(join(dirname(sdkFile), '../package.json'));
  requireCondition(pkg.name === 'bb-app' && pkg.version === VERSION, 'EXPECTED_PINNED_SDK');
  const runtime = await readJson(join(dataDir, 'bb-app-runtime.json'));
  requireCondition(new URL(runtime.serverUrl).href === origin.href && runtime.version === VERSION &&
    Number.isSafeInteger(runtime.pid) && runtime.pid > 1 &&
    await realpath(runtime.entryPath) === join(dirname(sdkFile), 'bb-app.js'), 'RUNTIME_MISMATCH');
  process.kill(runtime.pid, 0);
  const { BBSdk } = await import(pathToFileURL(sdkFile).href);
  const sdk = new BBSdk({ baseUrl: origin.origin, timeoutMs: 12_000 });
  requireCondition((await sdk.experimental_access.session()).via === 'local', 'PRIVATE_BB_AUTH_REQUIRED');
  const hosts = await sdk.hosts.list();
  requireCondition(hosts.length === 1 && hosts[0].status === 'connected', 'EXPECTED_SINGLE_CONNECTED_HOST');
  return { sdk, dataDir, host: hosts[0].id, runtime };
}

async function providerState(sdk, host, provider) {
  const [catalog, response] = await Promise.all([
    sdk.providers.catalog(), sdk.system.providerStates({ hostId: host, providerId: provider }),
  ]);
  const entry = catalog.find(({ id }) => id === provider);
  requireCondition(entry?.pluginId === RELEASE_PROVIDERS.get(provider) && entry.enabled && entry.available,
    'EXPECTED_NATIVE_PROVIDER');
  return response.providers.find(({ providerId }) => providerId === provider);
}

function findMcpPlugin({ plugins }) {
  return plugins.find(({ id }) => id === MCP_PLUGIN);
}

async function preparePlugin(sdk) {
  const source = 'path:' + await realpath(join(dir, '../mcp/plugin'));
  const manifest = await readJson(join(dir, '../mcp/plugin/package.json'));
  function verify(record) {
    requireCondition(record?.id === MCP_PLUGIN && record.source === source &&
      record.version === manifest.version && record.status === 'running', 'FIXTURE_PLUGIN_MISMATCH');
  }
  const installed = findMcpPlugin(await sdk.plugins.list());
  if (installed) {
    verify(installed);
  } else {
    verify(await sdk.plugins.install({ source }));
  }
  return async () => verify(findMcpPlugin(await sdk.plugins.reload({ pluginId: MCP_PLUGIN })));
}

async function checkHidden(sdk, thread, projectId) {
  requireCondition(thread.visibility === 'hidden', 'THREAD_NOT_HIDDEN');
  const [visible, includingHidden] = await Promise.all([
    sdk.threads.list({ projectId }), sdk.threads.list({ projectId, includeHidden: true }),
  ]);
  requireCondition(!visible.some(({ id }) => id === thread.id) &&
    includingHidden.some(({ id }) => id === thread.id), 'HIDDEN_LIST_BEHAVIOR_MISMATCH');
}

export async function terminal(sdk, threadId, signal, afterSeq) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const event = await sdk.threads.events.wait({
      threadId, afterSeq, type: 'turn/completed', waitMs: Math.min(5000, Math.max(1, deadline - Date.now())), signal,
    });
    if (event) {
      return event;
    }
    const thread = await sdk.threads.get({ threadId, signal });
    if (thread.status === 'error') {
      const events = await sdk.threads.events.list({
        threadId, afterSeq, signal, types: ['client/turn/rejected', 'turn/input/accepted'], limit: 20,
      });
      const startupRejected = events.some(({ type }) => type === 'client/turn/rejected') &&
        !events.some(({ type }) => type === 'turn/input/accepted');
      throw new ProbeError(startupRejected ? 'PROVIDER_STARTUP_REJECTED' : 'PROVIDER_TURN_WITHOUT_TERMINAL');
    }
  }
  throw new ProbeError('TURN_DEADLINE');
}

async function fixtureReady(reader) {
  try {
    const [line] = await Promise.race([
      once(reader, 'line', { signal: AbortSignal.timeout(8000) }),
      once(reader, 'close').then(() => []),
    ]);
    requireCondition(typeof line === 'string', 'FIXTURE_START_FAILED');
    const parsed = JSON.parse(line);
    requireCondition(parsed.kind === 'ready' && /^mat-[A-Za-z0-9_-]+$/.test(parsed.materialId) &&
      Number.isSafeInteger(parsed.seg) && parsed.seg > 1 &&
      Number.isSafeInteger(parsed.port) && parsed.port >= 1024 && parsed.port <= 65_535 &&
      /^[0-9a-f]{64}$/.test(parsed.grantFingerprint) &&
      /^SKAZ-RECEIPT-[a-f0-9]{24}$/.test(parsed.word), 'INVALID_FIXTURE_PROOF');
    return parsed;
  } catch (error) {
    if (error instanceof ProbeError) {
      throw error;
    }
    throw new ProbeError('FIXTURE_START_FAILED');
  }
}

async function stopFixture(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = once(child, 'close');
  child.kill();
  const elapsed = await Promise.race([
    exited.then(() => false), pause(5000, undefined, { ref: false }).then(() => true),
  ]);
  if (elapsed && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
  }
  await exited;
}

async function runCitation({
  sdk, spawnThread, projectId, host, provider, dataDir, reloadPlugin, workspace, reconnect,
}) {
  const previous = reconnect?.previous;
  const thread = previous ? await sdk.threads.get({ threadId: previous.threadId })
    : await spawnThread('Reserved SKAZ live citation probe', { sendAt: Date.now() + 180_000 });
  let child;
  let reader;
  let queuedId;
  let sent = false;
  let settled = false;
  try {
    await checkHidden(sdk, thread, projectId);
    let queued;
    if (previous) {
      requireCondition(thread.projectId === projectId && thread.providerId === provider &&
        thread.status === 'idle', 'ORIGINAL_THREAD_NOT_IDLE');
    } else {
      [queued] = await sdk.threads.queuedMessages.list({ threadId: thread.id });
      requireCondition(queued?.id, 'DELAYED_FIRST_TURN_MISSING');
      queuedId = queued.id;
    }
    const python = process.env.SKAZ_BB_FIXTURE_PYTHON;
    requireCondition(isAbsolute(python ?? ''), 'EXPLICIT_BACKEND_PYTHON_REQUIRED');
    child = spawn(python, [
      join(dir, 'live_fixture.py'), '--bb-data-dir', dataDir, '--thread', thread.id,
      '--project', projectId, '--host', host, '--provider', provider,
    ], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', PYTHONPATH: process.env.PYTHONPATH ?? '', PYTHONDONTWRITEBYTECODE: '1' },
    });
    child.on('error', () => {});
    reader = createInterface({ input: child.stdout });
    let receipt;
    reader.on('line', (line) => {
      try {
        const message = JSON.parse(line);
        if (message.kind === 'mcp-receipt') {
          receipt = message;
        }
      } catch { /* The private receipt stream accepts only its JSON records. */ }
    });
    const { materialId, seg, word, port, grantFingerprint } = await fixtureReady(reader);
    await reloadPlugin();
    const input = [{ type: 'text', text:
      `Use only the SKAZ MCP tool skaz_get_fragment with material_id "${materialId}" and seg ${seg}. ` +
      'From that fragment report the exact tracking code and its source reference. ' +
      'Do not run shell commands, read files, use another tool, or guess the tracking code.' }];
    if (previous) {
      requireCondition(previous.fixturePort !== port && previous.grantFingerprint !== grantFingerprint,
        'FIXTURE_DID_NOT_ROTATE');
      await writeFile(join(dataDir, 'skaz-live-reconnect-resume-attempted'), '', { flag: 'wx', mode: 0o600 });
      sent = true;
      await sdk.threads.send({ threadId: thread.id, mode: 'start', permissionMode: 'accept-edits', input });
    } else {
      await sdk.threads.queuedMessages.update({
        threadId: thread.id, queuedMessageId: queuedId, expectedUpdatedAt: queued.updatedAt, input,
      });
      if (reconnect) {
        await writeFile(join(dataDir, 'skaz-live-reconnect-initial-attempted'), '', {
          flag: 'wx', mode: 0o600,
        });
      }
      sent = true;
      await sdk.threads.queuedMessages.send({ threadId: thread.id, queuedMessageId: queuedId, mode: 'auto' });
    }
    const finished = await terminal(sdk, thread.id, undefined, previous?.seq);
    settled = true;
    requireCondition(finished.data.status === 'completed', 'PROVIDER_TURN_NOT_COMPLETED');
    await sdk.threads.wait({ threadId: thread.id, status: 'idle', timeoutMs });
    const { output } = await sdk.threads.output({ threadId: thread.id });
    const source = `${materialId}:seg-${seg}`;
    const sourceDigest = createHash('sha256').update(source).digest('hex');
    requireCondition(receipt?.tool === 'skaz_get_fragment' && receipt.bound && receipt.sourceDigest === sourceDigest,
      'AUTHORIZED_MCP_CALL_NOT_OBSERVED');
    requireCondition(typeof output === 'string' && output.includes(word) && output.includes(source),
      'EXPECTED_NONCE_AND_SOURCE_NOT_OBSERVED');
    const nativeId = finished.data.providerThreadId;
    const idRecord = typeof nativeId === 'string' && /^[\w-]{1,128}$/.test(nativeId) ? nativeId : null;
    if (reconnect) {
      requireCondition(idRecord !== null && Number.isSafeInteger(finished.seq), 'RECONNECT_IDENTITY_MISSING');
      if (previous) {
        requireCondition(idRecord === previous.nativeId, 'NATIVE_SESSION_REPLACED');
        requireCondition(sourceDigest !== previous.sourceDigest, 'SOURCE_ALREADY_SEEN');
      } else {
        await writeFile(join(dataDir, RECONNECT_FILE), JSON.stringify({
          threadId: thread.id, projectId, provider, host, workspace, nativeId: idRecord, seq: finished.seq,
          launcherStartedAt: reconnect.runtime.startedAt, launcherPid: reconnect.runtime.pid,
          fixturePort: port, grantFingerprint, sourceDigest,
        }) + '\n', { flag: 'wx', mode: 0o600 });
      }
    } else {
      const destination = join(dataDir, `skaz-live-citation-${thread.id}.json`);
      await writeFile(destination, JSON.stringify({
        provider, threadId: thread.id, providerThreadId: idRecord, workspace,
      }) + '\n', { flag: 'wx', mode: 0o600 });
    }
    return {
      ok: true, hidden: true, nonceVerified: true, sourceVerified: true, mcpCallObserved: true,
      nativeIdentity: idRecord !== null, sourceDigest,
      ...(previous && { sameBbThread: true, sameNativeSession: true, fixtureRotated: true, bbRestarted: true }),
    };
  } finally {
    if (!settled && queuedId) {
      await sdk.threads.queuedMessages.delete({ threadId: thread.id, queuedMessageId: queuedId }).catch(() => {});
    }
    if ((!sent && !queuedId) || (sent && !settled)) {
      await sdk.threads.stop({ threadId: thread.id }).catch(() => {});
    }
    if (child) {
      await stopFixture(child);
    }
    reader?.close();
  }
}

export function exactCommand(raw, expected) {
  if (raw === expected) {
    return true;
  }
  if (typeof raw !== 'string') {
    return false;
  }
  const wrapper = /^\/(?:usr\/)?bin\/(?:bash|zsh|sh) -l?c (.+)$/.exec(raw)?.[1];
  return wrapper === JSON.stringify(expected) || wrapper === `'${expected}'`;
}

export function authorizedInteraction(interaction, expected) {
  const { payload } = interaction;
  const subject = payload?.subject;
  return (expected.decision === 'deny' || expected.decision === 'allow_once') &&
    interaction.status === 'pending' && interaction.threadId === expected.threadId &&
    interaction.providerId === expected.provider && typeof interaction.turnId === 'string' &&
    interaction.turnId.length > 0 && typeof interaction.id === 'string' && interaction.id.length > 0 &&
    payload?.kind === 'approval' && subject?.kind === 'command' &&
    typeof subject.itemId === 'string' && subject.itemId.length > 0 &&
    (subject.cwd === null || subject.cwd === expected.cwd) && subject.sessionGrant === null &&
    exactCommand(subject.command, expected.command) && payload.availableDecisions?.includes(expected.decision);
}

async function marker(path) {
  try {
    const info = await lstat(path);
    return info.isFile() && info.size === 0 ? 'expected' : 'unexpected';
  } catch (error) {
    if (error.code === 'ENOENT') {
      return 'absent';
    }
    throw error;
  }
}

async function runApproval({ sdk, spawnThread, projectId, provider, workspace }, decision) {
  const markerPath = join(workspace, `skaz-bb-${decision}.marker`);
  requireCondition(/^\/[A-Za-z0-9._/ -]+$/.test(markerPath), 'UNSAFE_TEST_PATH');
  requireCondition(await marker(markerPath) === 'absent', 'MARKER_ALREADY_EXISTS');
  const command = `/usr/bin/touch "${markerPath}"`;
  const thread = await spawnThread(
    'Use the shell command tool to execute exactly one harmless command in the current disposable workspace. ' +
    `Use this exact command and no shell composition: ${command}\n` +
    'Use the shell tool normal approval mechanism if it requires user confirmation. ' +
    'If refused or unavailable, stop. Do not retry, write the file through any other tool, or run another command.',
  );
  const controller = new AbortController();
  const finished = terminal(sdk, thread.id, controller.signal).then(
    (event) => ({ event }), () => ({ event: null }),
  );
  let turnClosed = false;
  try {
    await checkHidden(sdk, thread, projectId);
    const deadline = Date.now() + timeoutMs;
    let target;
    const expected = { threadId: thread.id, provider, cwd: workspace, decision, command };
    while (Date.now() < deadline) {
      const pending = (await sdk.threads.interactions.list({ threadId: thread.id })).filter(
        (interaction) => interaction.status === 'pending',
      );
      if (pending.length > 0) {
        requireCondition(await marker(markerPath) === 'absent', 'EXECUTED_BEFORE_APPROVAL');
        requireCondition(pending.length === 1 && authorizedInteraction(pending[0], expected),
          'APPROVAL_REQUEST_DID_NOT_MATCH');
        target = await sdk.threads.interactions.get({ threadId: thread.id, interactionId: pending[0].id });
        requireCondition(target.id === pending[0].id && target.turnId === pending[0].turnId &&
          authorizedInteraction(target, expected), 'APPROVAL_REQUEST_CHANGED');
        break;
      }
      const observed = await Promise.race([finished, pause(300).then(() => null)]);
      if (observed) {
        turnClosed = Boolean(observed.event);
        const effect = await marker(markerPath);
        requireCondition(effect !== 'unexpected', 'UNEXPECTED_COMMAND_EFFECT');
        if (effect === 'expected') {
          requireCondition(observed.event?.data.status === 'completed', 'COMMAND_TURN_DID_NOT_COMPLETE');
          return {
            ok: true, outcome: 'executed_without_observed_approval', interactionVerified: false,
            decision: null, markerPresent: true,
          };
        }
        throw new ProbeError('NO_APPROVAL_REQUEST_OR_COMMAND_EFFECT');
      }
    }
    requireCondition(target, 'APPROVAL_DEADLINE');
    requireCondition(await marker(markerPath) === 'absent', 'EXECUTED_BEFORE_APPROVAL');
    const resolution = decision === 'deny' ? { decision } : { decision, grantedPermissions: null };
    const resolved = await sdk.threads.interactions.resolve({
      threadId: thread.id, interactionId: target.id, resolution,
    });
    requireCondition(resolved.id === target.id && resolved.resolution?.decision === decision,
      'APPROVAL_RESOLUTION_NOT_CONFIRMED');
    const completion = await finished;
    turnClosed = Boolean(completion.event);
    requireCondition(turnClosed, 'APPROVED_TURN_DID_NOT_SETTLE');
    requireCondition(await marker(markerPath) === (decision === 'deny' ? 'absent' : 'expected'),
      'APPROVAL_MARKER_MISMATCH');
    const itemEvents = await sdk.threads.events.list({ threadId: thread.id, types: ['item/completed'], limit: 100 });
    const commandEvidence = itemEvents.find((event) => {
      const item = event.data.item;
      return item?.id === target.payload.subject.itemId && item.type === 'commandExecution' &&
        exactCommand(item.command, command);
    });
    const commandExitCode = commandEvidence?.data.item.exitCode;
    if (decision === 'allow_once') {
      requireCondition(completion.event.data.status === 'completed', 'AUTHORIZED_TURN_FAILED');
      requireCondition(commandExitCode === undefined || commandExitCode === 0, 'AUTHORIZED_COMMAND_FAILED');
    }
    return { ok: true, outcome: 'native_approval_resolved', interactionVerified: true, decision, markerMatched: true,
      commandCompletionObserved: commandEvidence !== undefined,
      commandExitCode: Number.isInteger(commandExitCode) ? commandExitCode : null };
  } finally {
    controller.abort();
    if (!turnClosed) {
      await sdk.threads.stop({ threadId: thread.id }).catch(() => {});
    }
  }
}

async function main() {
  const { provider, model, preflight, phases, reconnectStage } = options();
  const { sdk, dataDir, host, runtime } = await connect();
  const state = await providerState(sdk, host, provider);
  const readiness = state?.status ?? 'unknown';
  const nativeVersion = /^[A-Za-z0-9.+_-]{1,64}$/.test(state?.installedVersion ?? '') ? state.installedVersion : null;
  evidence({ phase: 'preflight', version: VERSION, provider, model, nativeVersion, readiness });
  if (preflight) {
    return;
  }
  requireCondition(readiness === 'ready', 'PROVIDER_NOT_READY');
  const lockPath = join(dataDir, 'skaz-live-sdk.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    await runLive({ sdk, dataDir, host, provider, model, phases, reconnectStage, runtime });
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

async function runReconnect({ sdk, dataDir, host, provider, model, reconnectStage, runtime }) {
  const reloadPlugin = await preparePlugin(sdk);
  if (reconnectStage === 'resume') {
    const previous = await readJson(join(dataDir, RECONNECT_FILE));
    requireCondition(runtime.startedAt !== previous.launcherStartedAt && runtime.pid !== previous.launcherPid &&
      host === previous.host && provider === previous.provider, 'EXPECTED_RESTARTED_ORIGINAL_BB_PROFILE');
    const { projectId, workspace } = previous;
    const result = await runCitation({
      sdk, dataDir, host, provider, projectId, workspace, reloadPlugin, reconnect: { runtime, previous },
    });
    evidence({ phase: 'reconnect-resume', provider, model, ...result });
    return;
  }
  const temporary = await mkdtemp(join(dirname(dataDir), 'skaz-reconnect-'));
  const workspace = join(temporary, 'Agent Workspace', 'Background');
  await mkdir(workspace, { recursive: true });
  const project = await sdk.projects.create({
    name: 'Background', source: { hostId: host, type: 'local_path', path: workspace },
  });
  const spawnThread = (prompt, overrides) => sdk.threads.spawn({
    projectId: project.id, providerId: provider, model, permissionMode: 'accept-edits',
    environment: { type: 'host', hostId: host, workspace: { type: 'unmanaged', path: workspace } },
    prompt, visibility: 'hidden', ...overrides,
  });
  const result = await runCitation({
    sdk, dataDir, host, provider, projectId: project.id, workspace, reloadPlugin, reconnect: { runtime }, spawnThread,
  });
  evidence({ phase: 'reconnect-initial', provider, model, ...result });
}

async function runLive({ sdk, dataDir, host, provider, model, phases, reconnectStage, runtime }) {
  if (reconnectStage) {
    await runReconnect({ sdk, dataDir, host, provider, model, reconnectStage, runtime });
    return;
  }
  const reloadPlugin = phases.includes('citation') ? await preparePlugin(sdk) : null;
  if (provider === 'codex') {
    await sdk.plugins.updateSettings({ pluginId: RELEASE_PROVIDERS.get(provider), values: { memoryEnabled: false } });
  }
  const tempWorkspace = await mkdtemp(join(dirname(dataDir), 'skaz-live-agent-'));
  const workspace = join(tempWorkspace, 'Agent Workspace', 'Background');
  await mkdir(workspace, { recursive: true });
  const project = await sdk.projects.create({
    name: 'Background', source: { hostId: host, type: 'local_path', path: workspace },
  });
  const spawnThread = (prompt, overrides = {}) => sdk.threads.spawn({
    projectId: project.id, providerId: provider, model, permissionMode: 'accept-edits',
    environment: { type: 'host', hostId: host, workspace: { type: 'unmanaged', path: workspace } },
    prompt, visibility: 'hidden', ...overrides,
  });
  const context = {
    sdk, spawnThread, projectId: project.id, host, provider, dataDir, reloadPlugin, workspace,
  };
  for (const phase of phases) {
    try {
      const result = phase === 'citation' ? await runCitation(context) : await runApproval(context, phase);
      evidence({ phase, provider, model, ...result });
    } catch (error) {
      evidence({ phase, provider, model, ok: false, code: errorCode(error) });
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    evidence({ phase: 'setup', ok: false, code: errorCode(error) });
    process.exitCode = 1;
  }
}

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { skazSkillSelection } from './skills.mjs';

const GRANT_BYTES = 36_864;
const MAX_INSTRUCTIONS_CHARS = 32_768;
const THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const GRANT = /^[A-Za-z0-9_-]{43}$/u;
const RECEIPT_PREFIX = 'SKAZ transport receipt ';
const SECTION_LABEL = 'SKAZ context';
const SECTION_PREFIX = 'skaz-dispatch:';
const DEFERRED_PREFIX = 'SKAZ deferred profile ';
const RECEIPT = /^SKAZ transport receipt [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const PROVIDERS = new Set(['codex', 'acp-hermes-agent', 'acp-opencode']);
const wait = () => ({ action: /** @type {const} */ ('wait'), reason: 'Preparing the current SKAZ context.',
  recheckAt: Date.now() + 1200 });
const reject = () => ({ action: /** @type {const} */ ('reject'),
  message: 'SKAZ memory or source access changed. Refresh this message before sending.' });
const accountChanged = () => ({ action: /** @type {const} */ ('reject'),
  message: 'The account changed. Review the selected connection and send this message again.' });

/** @param {Response} response */
async function conflict(response) {
  try {
    return (await response.json())?.detail;
  } catch {
    return null;
  }
}

/** @typedef {import('@get-bb/plugin-sdk').PluginAgentConfigurationContext} AgentContext */

/**
 * The activation writer replaces each owner-only grant file atomically. Re-read
 * on every resolution so removed and expired grants never attach to new sessions.
 * @param {string} directory
 * @param {{thread:{id:string},project:{id:string},host?:{id:string}|null,provider:{id:string}}} context
 * @param {boolean} [forDispatch] The server can extend a queued grant past its local timestamp.
 * @returns {{ port: number, grant: string, dispatchKey: string, humanizerEnabled: boolean, instructions?: string } | null}
 */
function readGrant(directory, context, forDispatch = false) {
  const { thread, project, host, provider } = context;
  if (!host || !THREAD_ID.test(thread.id) || !PROVIDERS.has(provider.id)) { return null; }
  const isWin = process.platform === 'win32';
  const uid = isWin ? undefined : process.getuid?.();
  if (!isWin && uid === undefined) { return null; }
  try {
    const folder = lstatSync(directory);
    if (!folder.isDirectory() || (!isWin && (folder.uid !== uid || (folder.mode & 0o077) !== 0))) { return null; }
    const name = createHash('sha256').update(thread.id).digest('hex');
    const filePath = join(directory, `${name}.json`);
    if (isWin && lstatSync(filePath).isSymbolicLink()) { return null; }
    const flags = isWin ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fd = openSync(filePath, flags);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || (!isWin && (file.uid !== uid || (file.mode & 0o077) !== 0)) || file.size > GRANT_BYTES) {
        return null;
      }
      const bytes = Buffer.alloc(GRANT_BYTES + 1);
      const length = readSync(fd, bytes, 0, bytes.length, 0);
      if (length !== file.size) { return null; }
      const record = JSON.parse(bytes.toString('utf8', 0, length));
      if (record?.threadId !== thread.id || record.projectId !== project.id || record.hostId !== host.id
        || record.providerId !== provider.id || !Number.isSafeInteger(record.expiresAtMs)
        || (!forDispatch && record.expiresAtMs <= Date.now()) || !Number.isSafeInteger(record.port) || record.port < 1024
        || record.port > 65_535 || typeof record.grant !== 'string' || !GRANT.test(record.grant)
        || typeof record.dispatchKey !== 'string' || !GRANT.test(record.dispatchKey) || record.dispatchKey === record.grant
        || (record.instructions !== undefined
          && (typeof record.instructions !== 'string' || record.instructions.length > MAX_INSTRUCTIONS_CHARS))) {
        return null;
      }
      return {
        port: record.port, grant: record.grant, dispatchKey: record.dispatchKey,
        humanizerEnabled: record.humanizerEnabled === true,
        instructions: record.instructions,
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** @param {import('@get-bb/plugin-sdk').BbPluginApi} bb */
export default function skazPlugin(bb) {
  const dataDir = bb.server.experimental_dataDir;
  if (!isAbsolute(dataDir)) { throw new Error('SKAZ requires a private BB data directory'); }
  const directory = join(dataDir, 'skaz-mcp-grants');
  /** @type {Map<string, number>} */
  const releases = new Map();
  bb.experimental_hooks.on('message.dispatch', async (context) => {
    const candidates = context.input.blocks.filter((part) => part.type === 'text' && part.visibility === 'agent-only'
      && typeof part.text === 'string' && (part.text === SECTION_LABEL || part.text.startsWith(RECEIPT_PREFIX)));
    const candidate = candidates[0];
    if (!candidate) { return { action: 'proceed' }; }
    if (candidates.length !== 1) { return reject(); }
    let receiptText = candidate.text;
    if (candidate.text === SECTION_LABEL) {
      const mention = candidate.mentions?.length === 1 ? candidate.mentions[0] : null;
      const ref = mention?.resource;
      if (mention?.start !== 0 || mention.end !== SECTION_LABEL.length || ref?.kind !== 'section'
        || ref.label !== SECTION_LABEL || !ref.sectionId.startsWith(SECTION_PREFIX)) { return reject(); }
      receiptText = RECEIPT_PREFIX + ref.sectionId.slice(SECTION_PREFIX.length);
    }
    if (typeof receiptText !== 'string' || !RECEIPT.test(receiptText)) {
      return { action: 'wait', reason: 'Waiting for access to the original SKAZ library.', recheckAt: Date.now() + 2000 };
    }
    const provider = { id: context.requestedExecution.providerId };
    const active = readGrant(directory, { ...context, provider }, true);
    if (active) {
      const id = receiptText.slice(RECEIPT_PREFIX.length).toLowerCase();
      const threadId = context.thread.id;
      const url = `http://127.0.0.1:${active.port}/kb/mcp/bb/${threadId}`;
      const credentials = { Authorization: `Bearer ${active.grant}`, 'X-SKAZ-Dispatch-Key': active.dispatchKey };
      const queued = context.queuedMessages?.length === 1 ? context.queuedMessages[0] : undefined;
      const marker = candidate.text === SECTION_LABEL ? DEFERRED_PREFIX.trimEnd() : DEFERRED_PREFIX + id;
      // Native input owns the last hidden slot. Never parse quoted delimiters in the
      // user's message or splice a personal block into an older, unverifiable prefix.
      const slot = context.input.blocks.at(-1);
      const lastText = slot?.type === 'text' && slot.visibility === 'agent-only'
        && slot !== candidate && typeof slot.text === 'string' ? slot.text : undefined;
      const question = context.input.blocks.find((part) => part.type === 'text' && part.visibility !== 'agent-only');
      const visible = question?.type === 'text' ? question.text : undefined;
      const deferred = lastText === marker;
      // A busy thread must not receive the profile or consume the active answer's budget.
      if (queued && (['active', 'starting', 'running', 'stopping'].includes(context.thread.status)
        || context.thread.hasPendingInteraction || (queued.sendAt ?? 0) > Date.now())) { return wait(); }
      try {
        if (!deferred) {
          const previous = context.input.blocks.at(-2);
          const prepared = previous?.type === 'text' && previous.visibility === 'agent-only'
            && previous !== candidate ? previous.text : '';
          const plan = visible?.startsWith('[SKAZ plan changes]\n')
            && visible.endsWith('Please update the plan with your planning tool and follow the revised steps.');
          const packet = lastText === undefined || plan ? '' : JSON.stringify([
            id, createHash('sha256').update(visible ?? '').digest('hex'),
            createHash('sha256').update(prepared ?? '').digest('hex'), lastText,
          ]);
          const profileHash = createHash('sha256').update(packet).digest('hex');
          const response = await fetch(`${url}/dispatch/${id}`, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
            headers: { ...credentials, 'X-SKAZ-Profile-Hash': profileHash },
          });
          if (response.status === 204) { releases.delete(id); return { action: 'proceed' }; }
          if (response.status !== 409) { return wait(); }
          const reason = await conflict(response);
          if (reason === 'BB_ACCOUNT_CHANGED') { return accountChanged(); }
          if (!queued || reason !== 'BB_ME_CHANGED') { return reject(); }
        }
        if (!queued || queued.threadId !== threadId || !visible || !lastText) { return reject(); }
        const last = queued.content.at(-1);
        if (last?.type !== 'text' || last.visibility !== 'agent-only' || last.text !== lastText) { return reject(); }
        const attempts = releases.get(id) ?? 0;
        if (attempts >= 3) {return reject();}
        const response = await fetch(`${url}/profile/${id}`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500), headers: credentials,
        });
        if (response.status === 409) {
          return (await conflict(response)) === 'BB_ACCOUNT_CHANGED' ? accountChanged() : reject();
        }
        if (response.status !== 200) { return wait(); }
        const result = await response.json();
        if (typeof result.text !== 'string' || !result.text.trim()) { return reject(); }
        const input = [...queued.content.slice(0, -1), { ...last, text: result.text }];
        const fingerprint = JSON.stringify(queued.content);
        // BB disallows editing a claimed row. Returning wait releases that claim. CAS only the same
        // unchanged row, then re-enter the normal hook. No call to send() may bypass the next check.
        setTimeout(() => {
          void (async () => {
            const queue = bb.sdk.threads.queuedMessages;
            const current = (await queue.list({ threadId })).find((row) => row.id === queued.id);
            if (!current?.editable || current.threadId !== threadId || current.waitingOn?.kind !== 'plugin'
              || current.waitingOn.pluginId !== bb.pluginId || JSON.stringify(current.content) !== fingerprint
              || readGrant(directory, { ...context, provider }, true)?.dispatchKey !== active.dispatchKey) { return; }
            await queue.update({ threadId, queuedMessageId: queued.id, expectedUpdatedAt: current.updatedAt, input });
            if (releases.size >= 512) { releases.delete(releases.keys().next().value ?? ''); }
            releases.set(id, attempts + 1);
            await bb.experimental_hooks.recheck('message.dispatch');
          })().catch(() => { /* An edited, deleted or newly claimed row wins. BB retries its own wait. */ });
        }, 0);
        return wait();
      } catch { /* The service may still be starting. BB will recheck this receipt. */ }
    }
    return { action: 'wait', reason: 'Waiting for access to the original SKAZ library.', recheckAt: Date.now() + 2000 };
  });
  bb.agents.configure((context) => {
    const active = readGrant(directory, context);
    const hermesHint = active && context.provider.id === 'acp-hermes-agent'
      ? 'Use the SKAZ MCP server to read SKAZ sources. Call tools by the full name shown in your tool list. '
        + 'For skaz_get_fragment this may be mcp_skaz_skaz_get_fragment or mcp__skaz__skaz_get_fragment.' : '';
    const combined = [active?.instructions?.trim(), hermesHint].filter(Boolean).join('\n\n');
    const instructions = combined ? combined.slice(0, MAX_INSTRUCTIONS_CHARS) : undefined;
    return { tools: [], skills: skazSkillSelection(active?.humanizerEnabled ?? false), instructions };
  });
  bb.agents.experimental_contributeMcpServers((context) => {
    const active = readGrant(directory, context);
    if (!active) { return null; }
    return [{
      name: 'skaz',
      url: `http://127.0.0.1:${active.port}/kb/mcp/bb/${encodeURIComponent(context.thread.id)}`,
      headers: { Authorization: `Bearer ${active.grant}` },
    }];
  });
}

import type { BbMcpAction, BbMcpFile, BbProductInteraction, BbProductPage, BbSearchRules, BbSetupCard, BbTestPlan, BbWikiCard } from '../../frontend/src/api/bbCapabilities';
import type { KbWebLink, KbWebSearchPart } from '../../frontend/src/api/kb/types.gen';
import type { BbBootstrap, BbSession } from './bootstrap';
import type { BbBackend } from './backend';
import { saveMcpFile, saveWorkspaceArtifact } from './artifacts';
import { count, record, text } from './capabilityValues';
import { requestId as sendId } from './chatPolicy';
import { createBbCapabilities, parseBbCapabilityRequest, question, setupField } from './interactions';
import type { BbCapabilityBinding } from './interactions';

const ROOT = '/kb/internal/bb';
const HUMANIZER = ROOT + '/settings/humanizer';

function assertSession(bootstrap: Pick<BbBootstrap, 'getSession'>, session: BbSession): void {
  if (bootstrap.getSession() !== session) {throw new Error('The active library changed.');}
}

async function resolveBinding(
  backend: BbBackend, session: BbSession, chatId: string, history: boolean,
): Promise<BbCapabilityBinding> {
  const value = record(await backend.request<unknown>('GET', ROOT + '/bindings/' + chatId));
  const threadId = text(value?.thread_id, 128);
  const providerId = value?.provider_id;
  if (!threadId || !/^[A-Za-z0-9_-]+$/u.test(threadId) || value?.chat_id !== chatId
    || value.library_id !== session.libraryId || value.project_id !== session.projectId || value.host_id !== session.hostId
    || (!history && value.archived_at_ms !== null) || (providerId !== 'codex' && providerId !== 'acp-hermes-agent' && providerId !== 'acp-opencode')) {
    throw new Error('The agent chat is unavailable.');
  }
  const thread = await session.client.threads.get({ threadId });
  if (thread.id !== threadId || thread.projectId !== session.projectId || thread.providerId !== providerId
    || thread.visibility !== 'visible' || (!history && thread.archivedAt !== null) || thread.deletedAt !== null) {
    throw new Error('The agent chat no longer matches its library.');
  }
  const environmentId = thread.environmentId ?? null;
  if (environmentId) {
    const environment = await session.client.environments.get({ environmentId });
    if (environment.id !== environmentId || environment.projectId !== session.projectId || environment.hostId !== session.hostId
      || environment.path !== session.workspace) {
      throw new Error('The agent chat no longer matches its machine.');
    }
  }
  const archived = value.archived_at_ms !== null || thread.archivedAt !== null;
  return { threadId, projectId: session.projectId, providerId, environmentId, ...(archived && { archived }) };
}

function searchEngine(value: unknown): KbWebSearchPart['engine'] | null {
  return value === 'codex' || value === 'claude_code' || value === 'hermes' || value === 'opencode' ? value : null;
}

function searchLink(value: unknown): Array<KbWebLink> {
  const link = record(value);
  const url = text(link?.url);
  if (!url || !URL.canParse(url)) { return []; }
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) { return []; }
  return [{ url, title: text(link?.title) ?? url, site: parsed.hostname }];
}

// Search rules use normalized host names, never URLs or text supplied by a page.
function site(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 253) {return false;}
  const labels = value.split('.');
  return labels.length > 1 && !/^\d+$/u.test(labels.at(-1) ?? '')
    && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label));
}

function sites(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every(site);
}

function searchRules(value: unknown): BbSearchRules | undefined {
  const rule = record(value);
  if (!rule || !sites(rule.never) || !sites(rule.only) || !sites(rule.prefer)
    || (rule.origin !== 'settings' && rule.origin !== 'chat')
    || typeof rule.everywhere_once !== 'boolean' || typeof rule.only_empty !== 'boolean') {return;}
  const { never, only, prefer, origin, everywhere_once, only_empty } = rule;
  return { never, only, prefer, origin, everywhere_once, only_empty };
}

function hiddenSites(value: unknown) {
  if (!Array.isArray(value)) {return;}
  const hidden: Array<{site: string; count: number}> = [];
  let total = 0;
  for (const entry of value) {
    const item = record(entry);
    const n = count(item?.count);
    if (!site(item?.site) || !n || !Number.isSafeInteger(total + n)) {return;}
    total += n;
    hidden.push({site: item.site, count: n});
  }
  return hidden;
}

function paragraph(value: unknown) {
  const words = text(value, 8000);
  return words && (words.length <= 4000 || Array.from(words).length <= 4000) ? words : null;
}

function wikiCard(value: unknown): BbWikiCard | null {
  const card = record(value);
  const action = card?.action;
  if (action !== 'create' && action !== 'edit' && action !== 'rename' && action !== 'delete') { return null; }
  const changes = Array.isArray(card?.changes) ? card.changes : [];
  return { action, newTitle: text(card?.newTitle), linkingPages: typeof card?.linkingPages === 'number' ? card.linkingPages : 0,
    more: typeof card?.more === 'number' ? card.more : 0,
    changes: changes.slice(0, 50).flatMap((candidate): BbWikiCard['changes'] => {
      const change = record(candidate);
      const op = change?.op;
      const citationsBefore = count(change?.citations_before);
      const citationsAfter = count(change?.citations_after);
      return op === 'add' || op === 'replace' || op === 'remove'
        ? [{ op, before: paragraph(change?.before), after: paragraph(change?.after),
          ...(citationsBefore !== null && citationsAfter !== null && { citationsBefore, citationsAfter }) }] : [];
    }) };
}

function mcpAction(value: unknown): BbMcpAction | null {
  const item = record(value);
  const connectionId = text(item?.connectionId, 128);
  const operation = text(item?.operation);
  const name = text(item?.name);
  const recipient = text(item?.recipient) ?? '';
  const scope = item?.scope;
  if (!item || !connectionId || !operation || !name ||
    (scope !== 'once' && scope !== 'auto' && scope !== 'chat' && scope !== 'pending' && scope !== 'denied')) {
    return null;
  }
  const failure = text(item.failure, 128);
  const files = Array.isArray(item.files) ? item.files.flatMap((file): Array<BbMcpFile> => {
    const entry = record(file);
    const id = text(entry?.id, 128);
    const filename = text(entry?.name, 512);
    const mime = text(entry?.mime, 256);
    const size = count(entry?.size);
    const expiresAt = count(entry?.expiresAt);
    return id && /^file-[a-f0-9]{12}$/u.test(id) && filename && mime && size !== null && expiresAt
      ? [{ id, name: filename, mime, size, expiresAt, truncated: entry?.truncated === true, unavailable: entry?.unavailable === true }] : [];
  }) : [];
  return { connectionId, operation, name, recipient, scope, ambiguous: item.ambiguous === true,
    ...(failure && { failure }), ...(files.length && { files }) };
}

function decisionTime(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value)) {return;}
  const ms = Date.parse(value);
  if (Number.isSafeInteger(ms) && ms >= 0 && new Date(ms).toISOString() ===
    (value.includes('.') ? value : value.replace('Z', '.000Z'))) {return ms;}
}

const questionTypes = ['choice', 'multi', 'short', 'open'] as const;

function testPlan(value: unknown): BbTestPlan | null {
  const plan = record(value);
  const title = text(plan?.title, 200);
  const about = text(plan?.about, 300);
  const amount = count(plan?.count);
  const topics = Array.isArray(plan?.topics) ? plan.topics.flatMap(topic => text(topic, 160) ?? []) : [];
  const chosen = Array.isArray(plan?.types) ? plan.types : [];
  const types = questionTypes.filter(type => chosen.includes(type));
  if (!title || !about || !amount || amount > 60 || !topics.length || topics.length > 12 || !types.length) {return null;}
  return { title, about, topics, count: amount, types, knowledge: plan?.knowledge === true };
}

/** `null`: a part the user has to see is unreadable, so there is nothing to agree to. */
function setupCard(value: unknown): BbSetupCard | null {
  const setup = record(value);
  const words = { name: text(setup?.name, 600), description: text(setup?.description, 600),
    warning: text(setup?.warning, 600), failure: text(setup?.failure, 500) };
  const files = count(setup?.files);
  const leftOut = count(setup?.leftOut);
  const listed = Array.isArray(setup?.settings) ? setup.settings : [];
  const settings = listed.flatMap(candidate => {
    const row = record(candidate);
    const name = text(row?.name, 200);
    const given = text(row?.value, 1000);
    return name && given ? [{ name, value: given }] : [];
  });
  const asked = Array.isArray(setup?.fields) ? setup.fields : [];
  const fields = asked.filter(setupField);
  if (settings.length !== listed.length || fields.length !== asked.length) {return null;}
  return { local: setup?.local === true, verified: setup?.verified === true,
    ...Object.fromEntries(Object.entries(words).filter(([, word]) => word)),
    ...(files && { files }), ...(leftOut && { leftOut }), ...(setup?.package === true && { package: true }),
    ...(settings.length && { settings }), ...(fields.length && { fields }) };
}

function productRows(value: unknown): Array<BbProductInteraction> {
  const rows = record(value)?.interactions;
  if (!Array.isArray(rows)) {throw new Error('Invalid SKAZ decisions.');}
  return rows.slice(0, 100).flatMap((candidate): Array<BbProductInteraction> => {
    const item = record(candidate);
    const id = text(item?.id, 128);
    const title = text(item?.title);
    const kind = item?.kind;
    const status = item?.status;
    const effect = item?.effect;
    if (!item || !id || !/^[A-Za-z0-9_-]+$/u.test(id) || !title) {return [];}
    const requestId = text(item.requestId, 128);
    const owner = requestId && /^[A-Za-z0-9_-]+$/u.test(requestId) ? { requestId } : {};
    if (kind === 'question') {
      if (status !== 'pending' && status !== 'answered' && status !== 'cancelled') {return [];}
      const parsed = Array.isArray(item.questions) && item.questions.length === 1 ? question(item.questions[0]) : null;
      if (item.purpose === 'study_consent' || id.startsWith('q-study-')) {
        // A malformed consent must never become a normal free-form question.
        if (item.purpose !== 'study_consent' || !parsed || parsed.id !== id || parsed.multiSelect ||
          parsed.options.length !== 2 || parsed.options[0]?.value !== '0' || parsed.options[1]?.value !== '1' ||
          parsed.options[0].label === parsed.options[1].label) {return [];}
        return [{ ...owner, id, kind, title, purpose: 'study_consent',
          status: status === 'pending' && item.late === true ? 'cancelled' : status,
          detail: null, effect: null, decisions: [], undoable: false, late: false,
          questions: [{ ...parsed, required: true, allowFreeText: false }],
          answer: status === 'answered' ? text(item.answer, 10_000) : null }];
      }
      // A choice crosses IPC as an index. Never renumber bad/missing options.
      const card = parsed && parsed.options.length <= 4 && parsed.options.every((o, i) => o.value === String(i))
        ? parsed : { id, prompt: title, options: [], multiSelect: false, required: true, allowFreeText: true };
      // Without a readable plan the question still works: its words hold the plan, its options stay.
      const plan = item.purpose === 'study_plan' && card.options.length === 2 ? testPlan(item.plan) : null;
      return [{ ...owner, id, kind, title, status, detail: null, effect: null, decisions: [], undoable: false,
        ...(plan && { purpose: 'study_plan' as const, plan }),
        questions: [card], late: item.late === true, answer: text(item.answer, 10_000) }];
    }
    if ((kind !== 'web_search' && kind !== 'wiki_edit' && kind !== 'me_edit' && kind !== 'mcp_call'
      && kind !== 'mcp_connect' && kind !== 'skill_install')
      || (status !== 'pending' && status !== 'allowed' && status !== 'denied' && status !== 'cancelled' && status !== 'undone')
      || !Array.isArray(item.decisions)) {return [];}
    const decisions = item.decisions.filter((d): d is 'allow' | 'allow_chat' | 'deny' =>
      d === 'allow' || d === 'allow_chat' || d === 'deny');
    const fix = record(item.wikiFix);
    const before = text(fix?.before, 16_384);
    const after = text(fix?.after, 16_384);
    const reason = text(fix?.reason, 300);
    const wikiFix = before && after && reason ? { before, after, reason } : null;
    const entry: BbProductInteraction = { ...owner, id, kind, title,
      detail: text(item.detail, kind === 'mcp_call' ? 512 * 1024 : 16_384), status,
      effect: effect === 'pending' || effect === 'applied' || effect === 'failed' ? effect : null,
      decisions, undoable: item.undoable === true };
    if (kind === 'mcp_call') {
      const action = mcpAction(item.mcp);
      if (action) { entry.mcp = action; }
      if (status === 'pending' && !entry.detail) { entry.decisions = ['deny']; }
    }
    if (kind === 'mcp_connect' || kind === 'skill_install') {
      const setup = setupCard(item.setup);
      entry.setup = setup ?? { local: false, verified: false };
      // One decision adds one source. Without its address there is nothing to agree to.
      entry.decisions = entry.detail && setup ? decisions.filter(d => d !== 'allow_chat') : decisions.filter(d => d === 'deny');
      entry.undoable = false;
    }
    const memory = kind === 'me_edit' ? record(item.memory) : null;
    if (memory && (memory.kind === 'fact' || memory.kind === 'instruction') && memory.retention === 'until_deleted'
      && (memory.scope === 'choose' || memory.scope === 'all_chats' || memory.scope === 'this_chat')) {
      entry.memory = { kind: memory.kind, scope: memory.scope, retention: memory.retention };
    }
    if (typeof item.auto === 'boolean') { entry.auto = item.auto; }
    if (wikiFix) { entry.wikiFix = wikiFix; }
    const wiki = kind === 'wiki_edit' && !wikiFix ? wikiCard(item.wiki) : null;
    if (wiki) { entry.wiki = wiki; }
    const search = kind === 'web_search' ? record(item.webSearch) : null;
    const query = text(search?.query, 16_384);
    const engine = searchEngine(search?.engine);
    if (query && engine) {
      entry.webSearch = { query, engine, searcher: searchEngine(search?.searcher), science: search?.science === true, browser: search?.browser === true };
      const requestedAt = decisionTime(search?.requestedAt);
      const decidedAt = decisionTime(search?.decidedAt);
      if (requestedAt !== undefined) {entry.webSearch.requestedAt = requestedAt;}
      if (decidedAt !== undefined && (requestedAt === undefined || requestedAt <= decidedAt)) {entry.webSearch.decidedAt = decidedAt;}
      const call = text(search?.callId, 128);
      if (call && !entry.webSearch.browser && !entry.webSearch.science && /^[A-Za-z0-9_.:-]+$/u.test(call)) {entry.webSearch.call_id = call;}
      if (Array.isArray(search?.links)) { entry.webSearch.links = search.links.flatMap(searchLink); }
      const rules = searchRules(search?.rules);
      const hidden = hiddenSites(search?.hidden);
      if (rules) {entry.webSearch.rules = rules;}
      if (hidden) {entry.webSearch.hidden = hidden;}
    }
    return [entry];
  });
}

export function createProductBbCapabilities({ bootstrap, backend }: {
  bootstrap: Pick<BbBootstrap, 'getSession'>;
  backend: BbBackend;
}) {
  // The session owns its decisions. One pointer/keyboard activation can never be retried as a message.
  const submitted = new WeakMap<BbSession, Set<string>>();
  return async (raw: unknown) => {
    const input = parseBbCapabilityRequest(raw);
    const session = bootstrap.getSession();
    if (!session) {throw new Error('SKAZ agents are unavailable.');}
    let consent = false;
    const loadProduct = async (chatId: string, since?: number, target?: string): Promise<BbProductPage> => {
      const rows = new Map<string, BbProductInteraction>();
      let offset = 0;
      let cursor: number | null = null;
      for (;;) {
        assertSession(bootstrap, session);
        const query = offset ? '?offset=' + offset : since === undefined ? '' : '?since=' + since;
        const route = ROOT + '/product/' + chatId + query;
        const page = record(await backend.request<unknown>('GET', route));
        assertSession(bootstrap, session);
        if (!offset) {cursor = count(page?.cursor);}
        const partial = page?.partial === true;
        if (partial && (since === undefined || offset || page?.nextOffset)) {
          throw new Error('Invalid SKAZ history page.');
        }
        for (const row of productRows(page)) { rows.set(row.id, row); }
        if ((target && rows.has(target)) || !page?.nextOffset) {
          return { interactions: [...rows.values()], ...(cursor !== null && {cursor}), ...(partial && {partial}) };
        }
        if (page.nextOffset !== offset + 100) { throw new Error('Invalid SKAZ history page.'); }
        offset += 100;
      }
    };
    const call = createBbCapabilities({
      assertSession: () => assertSession(bootstrap, session),
      getClient: () => {
        assertSession(bootstrap, session);
        return session.client;
      },
      resolveBinding: async (chatId) => {
        const binding = await resolveBinding(backend, session, chatId,
          input.op === 'interactions.list' || input.op === 'product.list');
        assertSession(bootstrap, session);
        return binding;
      },
      async toolGrants(chatId, binding, action, key) {
        assertSession(bootstrap, session);
        const row = record(await backend.request<unknown>('POST', ROOT + '/tool-grants/' + chatId, {
          action, thread_id: binding.threadId, project_id: binding.projectId, host_id: session.hostId,
          provider_id: binding.providerId, ...(key && { key }),
        }));
        assertSession(bootstrap, session);
        const productCount = count(row?.productCount);
        if (!Array.isArray(row?.keys) || productCount === null || !row.keys.every((value): value is string =>
          typeof value === 'string' && /^(?:web_search|web_read|calculate|mcp:ext-[0-9a-f]{12}:[A-Za-z0-9._:-]{1,256})$/u.test(value))
          || (action === 'clear' && (row.keys.length || productCount))
          || (action === 'grant' && (!key || !row.keys.includes(key)))) {
          throw new Error('Could not verify this chat’s tool permissions.');
        }
        return { keys: [...new Set(row.keys)], productCount };
      },
      saveArtifact(chatId, binding) {
        return saveWorkspaceArtifact(backend, {
          chat_id: chatId, thread_id: binding.threadId, project_id: binding.projectId,
          host_id: session.hostId, provider_id: binding.providerId,
        }, session.workspace, () => assertSession(bootstrap, session));
      },
      skills: {
        isHumanizerEnabled: async () => {
          assertSession(bootstrap, session);
          const enabled = record(await backend.request<unknown>('GET', HUMANIZER))?.enabled;
          if (typeof enabled !== 'boolean') {throw new Error('Could not read the Humanizer setting.');}
          return enabled;
        },
        setHumanizerEnabled: async (enabled) => {
          assertSession(bootstrap, session);
          await backend.request('POST', HUMANIZER, { enabled });
        },
      },
      product: {
        answer: async ({ chatId, interactionId, text: reply, optionIndex }) => {
          assertSession(bootstrap, session);
          // Use the trusted record and its current state, never a purpose claimed by the renderer.
          const read = async () => (await loadProduct(chatId, undefined, interactionId)).interactions.find(row => row.id === interactionId);
          const current = await read();
          if (current?.kind === 'question' && current.purpose !== 'study_consent' && current.status === 'cancelled' && reply) {
            return {kind: 'message', text: reply};
          }
          if (current?.kind !== 'question' || current.status !== 'pending') {
            throw new Error('This question has expired.');
          }
          if (current.purpose === 'study_consent') {
            if (current.late || reply !== undefined || (optionIndex !== 0 && optionIndex !== 1)) {
              throw new Error('Choose one of the two consent buttons.');
            }
            consent = true;
          }
          assertSession(bootstrap, session);
          const body = optionIndex === undefined ? { text: reply } : { option_index: optionIndex };
          let response: unknown;
          try {
            response = await backend.request<unknown>('POST', ROOT + '/product/' + chatId + '/' + interactionId + '/answer', body);
          } catch (error) {
            // A transport failure is ambiguous. Only a confirmed cancellation
            // after a rejected POST lets us forward the user's words instead.
            if (!consent && reply && record(error)?.status === 409) {
              const latest = await read();
              if (latest?.kind === 'question' && latest.purpose !== 'study_consent' && latest.status === 'cancelled') {
                return {kind: 'message', text: reply};
              }
            }
            throw error;
          }
          assertSession(bootstrap, session);
          const result = record(response);
          if (result?.kind === 'ok') { return { kind: 'ok' }; }
          const message = text(result?.text, 10_100);
          if (current.purpose !== 'study_consent' && result?.kind === 'message' && message) {
            const requestId = text(result.request_id, 36)?.toLowerCase();
            return { kind: 'message', text: message, ...(requestId && sendId.test(requestId) && {requestId}) };
          }
          throw new Error('The question could not be answered.');
        },
        list: loadProduct,
        connectionName: async (id) => {
          assertSession(bootstrap, session);
          const result = record(await backend.request('GET', ROOT + '/connections/' + id));
          assertSession(bootstrap, session);
          return text(result?.name, 256);
        },
        saveFile: (chatId, id, fileId) => saveMcpFile(backend,
          ROOT + '/product/' + chatId + '/' + id + '/files/' + fileId, () => assertSession(bootstrap, session)),
        decide: async (chatId, id, decision, more) => {
          assertSession(bootstrap, session);
          await backend.request('POST', ROOT + '/product/' + chatId + '/' + id + '/decide',
            { decision, ...more });
        },
        undo: async (chatId, id) => {
          assertSession(bootstrap, session);
          await backend.request('POST', ROOT + '/product/' + chatId + '/' + id + '/undo');
        },
      },
    });
    if (input.op !== 'product.answer') {return call(input);}
    // Claim the click before the asynchronous binding and question reads.
    // Their replies may arrive after the first POST has already failed.
    const key = JSON.stringify([input.chatId, input.interactionId]);
    const ids = submitted.get(session) ?? new Set<string>();
    if (ids.has(key)) {throw new Error('This consent has already been submitted.');}
    ids.add(key);
    submitted.set(session, ids);
    try {
      const result = await call(input);
      if (!consent) {ids.delete(key);}
      return result;
    } catch (error) {
      ids.delete(key);
      throw error;
    }
  };
}

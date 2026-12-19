import type { BbProductInteraction, BbWikiCard } from '../../frontend/src/api/bbCapabilities';
import type { KbWebLink, KbWebSearchPart } from '../../frontend/src/api/kb/types.gen';
import type { BbBootstrap, BbSession } from './bootstrap';
import type { BbBackend } from './backend';
import { saveWorkspaceArtifact } from './artifacts';
import { record, text } from './capabilityValues';
import { createBbCapabilities, parseBbCapabilityRequest, question } from './interactions';
import type { BbCapabilityBinding } from './interactions';

const ROOT = '/kb/internal/bb';
const HUMANIZER = ROOT + '/settings/humanizer';

function assertSession(bootstrap: Pick<BbBootstrap, 'getSession'>, session: BbSession): void {
  if (bootstrap.getSession() !== session) {throw new Error('The active library changed.');}
}

async function resolveBinding(
  backend: BbBackend, session: BbSession, chatId: string,
): Promise<BbCapabilityBinding> {
  const value = record(await backend.request<unknown>('GET', ROOT + '/bindings/' + chatId));
  const threadId = text(value?.thread_id, 128);
  const providerId = value?.provider_id;
  if (!threadId || !/^[A-Za-z0-9_-]+$/u.test(threadId) || value?.chat_id !== chatId
    || value.library_id !== session.libraryId || value.project_id !== session.projectId || value.host_id !== session.hostId
    || value.archived_at_ms !== null || (providerId !== 'codex' && providerId !== 'acp-hermes-agent' && providerId !== 'acp-opencode')) {
    throw new Error('The agent chat is unavailable.');
  }
  const thread = await session.client.threads.get({ threadId });
  if (thread.id !== threadId || thread.projectId !== session.projectId || thread.providerId !== providerId
    || thread.visibility !== 'visible' || thread.archivedAt !== null || thread.deletedAt !== null) {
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
  return { threadId, projectId: session.projectId, providerId, environmentId };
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

function wikiCard(value: unknown): BbWikiCard | null {
  const card = record(value);
  const action = card?.action;
  if (action !== 'create' && action !== 'edit' && action !== 'rename' && action !== 'delete') { return null; }
  const changes = Array.isArray(card?.changes) ? card.changes : [];
  return { action, newTitle: text(card?.newTitle), linkingPages: typeof card?.linkingPages === 'number' ? card.linkingPages : 0,
    more: typeof card?.more === 'number' ? card.more : 0,
    changes: changes.slice(0, 20).flatMap((candidate): BbWikiCard['changes'] => {
      const change = record(candidate);
      const op = change?.op;
      return op === 'add' || op === 'replace' || op === 'remove'
        ? [{ op, before: text(change?.before, 2048), after: text(change?.after, 2048) }] : [];
    }) };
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
    if (kind === 'question') {
      if (status !== 'pending' && status !== 'answered' && status !== 'cancelled') {return [];}
      const parsed = Array.isArray(item.questions) && item.questions.length === 1 ? question(item.questions[0]) : null;
      // A choice crosses IPC as an index. Never renumber bad/missing options.
      const card = parsed && parsed.options.length <= 4 && parsed.options.every((o, i) => o.value === String(i))
        ? parsed : { id, prompt: title, options: [], multiSelect: false, required: true, allowFreeText: true };
      return [{ id, kind, title, status, detail: null, effect: null, decisions: [], undoable: false,
        questions: [card], late: item.late === true, answer: text(item.answer, 10_000) }];
    }
    if ((kind !== 'web_search' && kind !== 'wiki_edit' && kind !== 'me_edit' && kind !== 'mcp_call')
      || (status !== 'pending' && status !== 'allowed' && status !== 'denied' && status !== 'cancelled' && status !== 'undone')
      || !Array.isArray(item.decisions)) {return [];}
    const decisions = item.decisions.filter((d): d is 'allow' | 'allow_chat' | 'deny' =>
      d === 'allow' || d === 'allow_chat' || d === 'deny');
    const fix = record(item.wikiFix);
    const before = text(fix?.before, 16_384);
    const after = text(fix?.after, 16_384);
    const reason = text(fix?.reason, 300);
    const wikiFix = before && after && reason ? { before, after, reason } : null;
    const entry: BbProductInteraction = { id, kind, title, detail: text(item.detail, 16_384), status,
      effect: effect === 'pending' || effect === 'applied' || effect === 'failed' ? effect : null,
      decisions, undoable: item.undoable === true };
    if (typeof item.auto === 'boolean') { entry.auto = item.auto; }
    if (wikiFix) { entry.wikiFix = wikiFix; }
    const wiki = kind === 'wiki_edit' && !wikiFix ? wikiCard(item.wiki) : null;
    if (wiki) { entry.wiki = wiki; }
    const search = kind === 'web_search' ? record(item.webSearch) : null;
    const query = text(search?.query, 16_384);
    const engine = searchEngine(search?.engine);
    if (query && engine) {
      entry.webSearch = { query, engine, searcher: searchEngine(search?.searcher), science: search?.science === true, browser: search?.browser === true };
      if (Array.isArray(search?.links)) { entry.webSearch.links = search.links.flatMap(searchLink); }
    }
    return [entry];
  });
}

export function createProductBbCapabilities({ bootstrap, backend }: {
  bootstrap: Pick<BbBootstrap, 'getSession'>;
  backend: BbBackend;
}) {
  return async (raw: unknown) => {
    const input = parseBbCapabilityRequest(raw);
    const session = bootstrap.getSession();
    if (!session) {throw new Error('SKAZ agents are unavailable.');}
    const call = createBbCapabilities({
      getClient: () => {
        assertSession(bootstrap, session);
        return session.client;
      },
      resolveBinding: async (chatId) => {
        const binding = await resolveBinding(backend, session, chatId);
        assertSession(bootstrap, session);
        return binding;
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
          const body = optionIndex === undefined ? { text: reply } : { option_index: optionIndex };
          const result = record(await backend.request<unknown>('POST',
            ROOT + '/product/' + chatId + '/' + interactionId + '/answer', body));
          assertSession(bootstrap, session);
          if (result?.kind === 'ok') { return { kind: 'ok' }; }
          const message = text(result?.text, 10_100);
          if (result?.kind === 'message' && message) { return { kind: 'message', text: message }; }
          throw new Error('The question could not be answered.');
        },
        list: async (chatId) => {
          assertSession(bootstrap, session);
          return productRows(await backend.request<unknown>('GET', ROOT + '/product/' + chatId));
        },
        decide: async (chatId, id, decision) => {
          assertSession(bootstrap, session);
          await backend.request('POST', ROOT + '/product/' + chatId + '/' + id + '/decide', { decision });
        },
        undo: async (chatId, id) => {
          assertSession(bootstrap, session);
          await backend.request('POST', ROOT + '/product/' + chatId + '/' + id + '/undo');
        },
      },
    });
    return await call(input);
  };
}

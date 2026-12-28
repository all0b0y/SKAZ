import { setTimeout as delay } from 'node:timers/promises';
import type { BbBackend } from './backend';
import type { BbSession } from './bootstrap';
import type { BbChatBinding } from './chatBindings';
import type { PaperChatChange, PaperChatListener } from '../paperContract';
import { recordChatUsage } from './chatUsage';
import type { ChatUsageSink } from './chatUsage';
import { count, record } from './capabilityValues';
import { bbActivity } from './activity';
import { readEvidence, readReceipt } from './chatReceipts';
import { createLiveAssistantText, createLivePackets, LIVE_TEXT_EVENTS } from './chatLiveText';

type TimingSink = (items: Array<{ metric: string; ms: number }>) => void;
let timingSink: TimingSink | undefined;
let usageSink: ChatUsageSink | undefined;
/** Optional desktop sink. This module also runs in plain Node without Electron. */
export function setChatTimingSink(sink?: TimingSink, usage?: ChatUsageSink): void { timingSink = sink; usageSink = usage; }
const suffix = { codex: 'codex', 'acp-hermes-agent': 'hermes', 'acp-opencode': 'opencode' } as const;
type Provider = keyof typeof suffix;

type Stages = {
  configured?: string | null;
  compacting?: boolean;
  window?: { turn: string; remaining: number; model: string | null; provider: Provider };
  released?: { at: number; actionAt: number; contextMs: number; afterIdleStop: boolean };
  stop?: number;
};
// The owner is the active SDK client. Keep outstanding clocks bounded even
// when a user closes a tab before its first text. No clock starts a timer.
type ChatOwner = { threads: { get(input: { threadId: string }): Promise<{ id: string }> } };
const clocks = new WeakMap<ChatOwner, Map<string, Stages>>();
function stages(client: ChatOwner, threadId: string): Stages {
  let threads = clocks.get(client);
  if (!threads) { threads = new Map(); clocks.set(client, threads); }
  const found = threads.get(threadId);
  if (found) {return found;}
  if (threads.size >= 64) {
    const oldest = threads.keys().next();
    if (!oldest.done) { threads.delete(oldest.value); }
  }
  const next: Stages = {};
  threads.set(threadId, next);
  return next;
}

function timing(name: string, ms: number) {
  if (!timingSink || !Number.isFinite(ms) || ms < 0 || ms > 86_400_000) {return;}
  try { timingSink([{ metric: name, ms }]); } catch { /* Diagnostics never affect chat delivery. */ }
}

/** Measure through release of the final payload, excluding the placeholder.
 * Queued follow-ups and plan steering cannot be matched to a new turn yet. */
export function releasingChatInput(client: ChatOwner, threadId: string, began: number, idle: boolean, startedAt?: number) {
  if (!timingSink) {return;}
  const contextMs = performance.now() - began;
  if (idle) {
    const at = Date.now();
    const actionAt = startedAt !== undefined && Number.isFinite(startedAt) && startedAt <= at && startedAt >= at - 86_400_000
      ? startedAt : at - contextMs;
    stages(client, threadId).released = { at, actionAt, contextMs, afterIdleStop: bbActivity.takeResumed() };
  }
  timing('P09', contextMs);
}

export function stoppingChat(client: ChatOwner, threadId: string, provider: Provider) {
  if (!timingSink) {return;}
  const trace = stages(client, threadId);
  const start = Date.now();
  trace.stop = start;
  return (status?: string) => {
    if (trace.stop !== start) {return;}
    if (status === 'idle' || status === 'stopped') {
      timing('P14.' + suffix[provider], Date.now() - start);
      trace.stop = undefined;
    } else if (status === undefined) {trace.stop = undefined;}
  };
}

function eventClock(value: unknown, threadId: string) {
  if (!value || typeof value !== 'object' || !('threadId' in value) || value.threadId !== threadId ||
      !('createdAt' in value) || typeof value.createdAt !== 'number' || !Number.isSafeInteger(value.createdAt) ||
      !('data' in value) || !value.data || typeof value.data !== 'object' ||
      ('parentToolCallId' in value.data && value.data.parentToolCallId !== undefined && value.data.parentToolCallId !== null) ||
      !('scope' in value) || !value.scope || typeof value.scope !== 'object' ||
      !('kind' in value.scope) || value.scope.kind !== 'turn' ||
      !('turnId' in value.scope) || typeof value.scope.turnId !== 'string' || !('type' in value)) {return;}
  return { type: value.type, at: value.createdAt, turn: value.scope.turnId };
}

/** The reported size belongs to the messages the agent is about to drop. */
export function forgetWindow(client: ChatOwner, threadId: string) {
  const known = clocks.get(client)?.get(threadId);
  if (known) { known.window = undefined; }
}

export function configureWindow(client: ChatOwner, threadId: string, model: string | null) {
  const info = stages(client, threadId);
  if (info.configured !== model) {info.window = undefined;}
  info.configured = model;
}

// A refused command must leave the last exact measurement intact.
export function compactWindow(client: ChatOwner, threadId: string, state: string) {
  const info = stages(client, threadId);
  info.compacting = state === 'running';
  if (state === 'done') {info.window = undefined;}
}

export function availableTokens(client: ChatOwner, threadId: string, provider: Provider, model?: string | null) {
  const trace = clocks.get(client)?.get(threadId);
  const info = !trace?.compacting && trace?.window;
  return info && info.provider === provider && info.model === (model ?? null) ? info.remaining : undefined;
}

/** Add numeric clocks after the normal BB fragment validator has accepted an event. */
export function createTimedAssistantText(client: ChatOwner, threadId: string, providerId: Provider, model: string | null = null) {
  const text = createLiveAssistantText(threadId);
  configureWindow(client, threadId, model);
  let owner: {turn: string; model: string | null; configured: string | null} | undefined;
  const requestModel = (turn: string, name: unknown) => {
    if (owner?.turn !== turn || typeof name !== 'string') {return;}
    owner.model = name;
    const info = stages(client, threadId);
    if (info.window?.turn === turn) {
      if (info.configured === owner.configured) {info.window.model = name;}
      else {info.window = undefined;}
    }
  };
  let measured: { turn: string; startedAt: number; actionAt: number; contextMs: number; dispatchedAt: number } | undefined;
  const subscribedAt = Date.now();
  let eventAt: number | undefined;
  const provider = suffix[providerId];
  const accept = (event: unknown) => {
    const cursor = text.cursor;
    const changed = text.accept(event);
    if (text.cursor === cursor) {return changed;}
    const row = record(event);
    const data = record(row?.data);
    const turn = record(row?.scope)?.turnId;
    if (row?.type === 'turn/started' && isRootTurn(event) && typeof turn === 'string') {
      const named = record(data?.execution)?.model ?? data?.model;
      const configured = stages(client, threadId).configured;
      const selected = configured === undefined ? model : configured;
      owner = {turn, configured: selected, model: typeof named === 'string' ? named : selected};
    }
    if (row?.type === 'thread/compacted' && isRootTurn(event)) {compactWindow(client, threadId, 'done');}
    if (row?.type === 'thread/contextWindowUsage/updated' && isRootTurn(event) && owner && turn === owner.turn) {
      const usage = record(data?.contextWindowUsage);
      const capacity = count(usage?.modelContextWindow);
      const used = count(usage?.usedTokens);
      const info = stages(client, threadId);
      if (usage?.estimated !== true && capacity !== null && capacity > 0 && capacity <= 100_000_000 && used !== null && used >= 0
        && info.configured === owner.configured) {
        info.window = { turn: owner.turn, remaining: Math.max(0, capacity - used), model: owner.model, provider: providerId };
      }
    }
    if (usageSink && event && typeof event === 'object' && 'createdAt' in event
      && typeof event.createdAt === 'number' && event.createdAt >= subscribedAt) {
      try { recordChatUsage(event, provider, usageSink); } catch { /* Diagnostic failures never interrupt the stream. */ }
    }
    if (!timingSink) {return changed;}
    const stamp = eventClock(event, threadId);
    if (!stamp) {return changed;}
    const trace = clocks.get(client)?.get(threadId);
    if (stamp.type === 'turn/started') {
      measured = undefined;
      eventAt = undefined;
      if (trace?.released && stamp.at >= trace.released.at) {
        const { at, actionAt, contextMs, afterIdleStop } = trace.released;
        trace.released = undefined;
        measured = { turn: stamp.turn, startedAt: stamp.at, dispatchedAt: at, actionAt, contextMs };
        // BB exposes a native turn start, not a process-launch timestamp.
        timing('P10.' + provider, stamp.at - at);
        timing('P38.' + provider, stamp.at - actionAt);
        if (afterIdleStop) { timing('P38.' + provider + '.cold', stamp.at - actionAt); }
      }
    } else if (stamp.type === 'turn/completed') {
      if (trace?.stop !== undefined && stamp.at >= trace.stop) {
        timing('P14.' + provider, stamp.at - trace.stop);
        trace.stop = undefined;
      }
      if (measured?.turn === stamp.turn) {measured = undefined;}
    } else if (changed) {eventAt = stamp.at;}
    return changed;
  };
  function snapshot() {
    const update = text.snapshot();
    if (!update) { return; }
    if (eventAt !== undefined && eventAt >= subscribedAt) {Object.assign(update, { eventAt });}
    const first = update.items[0];
    if (measured && update.turnId === measured.turn && first) {
      // This is the first non-empty, top-level assistant text. Any
      // provider tools or waits before the first prose are included.
      timing('P11.' + provider, first.createdAt - measured.startedAt);
      Object.assign(update, { actionAt: measured.actionAt, dispatchedAt: measured.dispatchedAt, contextMs: measured.contextMs });
      measured = undefined;
    }
    return update;
  }
  return { get cursor() { return text.cursor; }, accept, snapshot, requestModel, published: () => text.published() };
}

type WatchSession = Pick<BbSession, 'libraryId' | 'projectId' | 'hostId'> & {
  client: Pick<BbSession['client'], 'subscribe'> & {
    threads: Pick<BbSession['client']['threads'], 'get' | 'events'>;
  };
};

function array(value: unknown): value is ReadonlyArray<unknown> { return Array.isArray(value); }

const UPDATE_INTERVAL_MS = 500;
const STATE_EVENTS = new Set(['turn/started', 'turn/completed', 'client/turn/rejected', 'provider/error',
  'system/error', 'system/thread/interrupted']);
const INTERACTION_EVENTS = new Set(['system/interaction/lifecycle', 'system/userQuestion/lifecycle', 'system/permissionGrant/lifecycle']);

// SKAZ approvals can block a tool without a native BB interaction. Watch its
// private cursor during the turn only. No event contents travel over IPC.
async function watchProduct(backend: BbBackend, id: string, signal: AbortSignal, current: () => boolean,
  invalidate: PaperChatListener) {
  let after = 0;
  while (!signal.aborted && current()) {
    try {
      const update = await backend.request<{ cursor: number; changed: boolean }>('GET',
        '/kb/internal/bb/product/' + id + '/changes?after=' + after, undefined, signal);
      if (signal.aborted || !current() || !Number.isSafeInteger(update.cursor) ||
          update.cursor < 1 || typeof update.changed !== 'boolean') { return; }
      after = update.cursor;
      if (update.changed) { invalidate(id, undefined, ['product']); }
    } catch {
      if (signal.aborted || !current()) { return; }
      await delay(2000, undefined, { signal }).catch(() => undefined);
    }
  }
}

function running(status: string) { return ['starting', 'active', 'running', 'stopping'].includes(status); }

function isRootTurn(value: unknown) {
  const row = record(value);
  if (!row) { return false; }
  const parent = row.parentToolCallId ?? record(row.data)?.parentToolCallId;
  return parent === undefined || parent === null;
}

function eventMetadata(value: unknown) {
  if (!value || typeof value !== 'object' || !('metadata' in value)) { return; }
  const meta = value.metadata;
  if (!meta || typeof meta !== 'object') { return; }
  const state = 'statusChange' in meta && meta.statusChange;
  const status = state && typeof state === 'object' && 'status' in state ? state.status : undefined;
  return {
    types: 'eventTypes' in meta && array(meta.eventTypes) ? meta.eventTypes : [],
    waiting: 'hasPendingInteraction' in meta && typeof meta.hasPendingInteraction === 'boolean' ? meta.hasPendingInteraction : undefined,
    status: typeof status === 'string' ? status : undefined,
  };
}

/** Resolve by the native clientRequestId. A fragment from a steered or aggregate turn
 * must go through the full authorized projection before it can be published. */
async function streamReceipt(owner: WatchSession['client'], threadId: string, turnId: string,
  cursor: number, signal: AbortSignal, requestModel: (turn: string, name: unknown) => void): Promise<string | undefined> {
  let beforeSeq = cursor + 1;
  const ids = new Set<string>();
  let started = false;
  for (let page = 0; page < 12; page++) {
    const rows = await owner.threads.events.list({ threadId, order:'desc', beforeSeq, limit:100, signal,
      types:['client/turn/requested','turn/input/accepted','turn/started','system/thread/interrupted'] });
    if (!array(rows)) {return;}
    for (const raw of rows) {
      const item = record(raw);
      const data = record(item?.data);
      if (item?.threadId !== threadId || item.parentToolCallId || data?.parentToolCallId) {continue;}
      if (item.type === 'system/thread/interrupted' && data?.reason === 'manual-stop') {return;}
      if (item.type === 'client/turn/requested') {
        if (typeof data?.requestId !== 'string' || !ids.has(data.requestId)) {continue;}
        // In descending order a request newer than the turn's start is a
        // steering input. Buffered text may still include the previous answer.
        if (!started) {return;}
        requestModel(turnId, record(data.execution)?.model);
        const metadata = readEvidence(data.input);
        if (metadata?.includes('"aggregate"')) {return;}
        return readReceipt(data.input);
      }
      const scope = record(item.scope);
      if (scope?.kind !== 'turn' || scope.turnId !== turnId) {continue;}
      if (item.type === 'turn/started') {started = true;}
      const native = data?.clientRequestId ?? data?.requestId;
      if (typeof native === 'string') {ids.add(native);}
      if (ids.size > 1) {return;}
    }
    const end = count(record(rows.at(-1))?.seq);
    if (rows.length < 100 || end === null || end >= beforeSeq) {break;}
    beforeSeq = end;
  }
}

/** One foreground native conversation. Normal updates re-read the authorized snapshot. */
export function createBbChatWatch(bootstrap: { getSession(): WatchSession | undefined; onSessionChanged?(listener: () => void): () => void }, backend: BbBackend,
  invalidate: PaperChatListener) {
  let revision = 0;
  let wanted: string | null = null;
  let reconnecting: ReturnType<typeof setTimeout> | undefined;
  let active: { id: string; threadId: string; session: WatchSession; unsubscribe: () => void } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function detach() {
    revision++;
    clearTimeout(reconnecting);
    reconnecting = undefined;
    clearTimeout(timer);
    timer = undefined;
    active?.unsubscribe();
    active = undefined;
  }
  async function connect(id: string, seen?: number, recovering = false) {
    const session = bootstrap.getSession();
    if (!session) { return; }
    const generation = revision;
    const row = await backend.request<BbChatBinding>('GET', '/kb/internal/bb/bindings/' + id);
    if (generation !== revision || bootstrap.getSession() !== session || row.chat_id !== id
      || row.archived_at_ms !== null || row.project_id !== session.projectId || row.host_id !== session.hostId || row.library_id !== session.libraryId) { return; }
    const threadId = row.thread_id;
    const thread = await session.client.threads.get({ threadId });
    const current = () => revision === generation && bootstrap.getSession() === session;
    if (!current() || thread.id !== threadId || thread.projectId !== row.project_id || thread.providerId !== row.provider_id
      || thread.visibility === 'hidden' || typeof thread.archivedAt === 'number' || typeof thread.deletedAt === 'number') { return; }

    let waiting = 'hasPendingInteraction' in thread && thread.hasPendingInteraction === true;
    let status = thread.status;
    let product: AbortController | undefined;
    function watchDecisions(enabled: boolean) {
      if (!enabled) { product?.abort(); product = undefined; }
      else if (!product) {
        product = new AbortController();
        void watchProduct(backend, row.chat_id, product.signal, current, invalidate);
      }
    }
    const pending = new Set<PaperChatChange>();
    let reconcile = false;
    let next = 0;
    const flush = () => {
      if (!current()) { return; }
      clearTimeout(timer);
      timer = undefined;
      next = Date.now() + UPDATE_INTERVAL_MS;
      const changes = reconcile ? undefined : [...pending];
      pending.clear();
      reconcile = false;
      if (changes) { invalidate(id, undefined, changes); }
      else { invalidate(id); }
    };
    const notify = (changes?: ReadonlySet<PaperChatChange>) => {
      if (!current()) { return; }
      if (!changes) { reconcile = true; }
      else { for (const change of changes) { pending.add(change); } }
      const delay = next - Date.now();
      if (delay <= 0 || pending.has('state') || pending.has('interactions')) { flush(); }
      else { timer ??= setTimeout(flush, delay); }
    };
    const controller = new AbortController();
    type Stream = { turn: string; receipt?: string; visible?: boolean; denied?: boolean; checking?: Promise<boolean>; until?: number };
    let stream: Stream | undefined;
    let recheck: ReturnType<typeof setTimeout> | undefined;
    function resetStream() {
      clearTimeout(recheck);
      stream = undefined;
    }
    function hide(entry: Stream) {
      if (!current() || entry !== stream) {return;}
      clearTimeout(recheck);
      if (entry.visible) {invalidate(id, {turnId:entry.turn, items:[], withheld:true});}
      entry.visible = false;
      notify(new Set(['state']));
    }
    function permitted(entry: Stream): Promise<boolean> {
      if (entry.denied || !entry.receipt || !current() || entry !== stream) {return Promise.resolve(false);}
      if (entry.checking) {return entry.checking;}
      if (entry.until && entry.until > Date.now()) {return Promise.resolve(true);}
      clearTimeout(recheck);
      const due = Date.now() + 900;
      entry.checking = backend.request<{inputs:object; withheld?:Array<string>}>('POST',
        '/kb/internal/bb/turn-inputs', {chat_id:id,thread_id:threadId,host_id:row.host_id,
          project_id:row.project_id,provider_id:row.provider_id,request_ids:[entry.receipt],check_only:true},
        controller.signal).then(verified => {
        if (!current() || entry !== stream) {return false;}
        if (!verified?.inputs || verified.withheld?.length) {
          entry.denied = true;
          hide(entry);
          return false;
        }
        entry.until = due;
        recheck = setTimeout(() => {
          entry.until = undefined;
          void permitted(entry);
        }, Math.max(0, due - Date.now()));
        return true;
      }).catch(() => {
        if (current() && entry === stream) {
          hide(entry);
          // A temporary failure needs a fresh authorized replay.
          reconnecting ??= setTimeout(reconnect, 1000);
        }
        return false;
      }).finally(() => {entry.checking = undefined;});
      return entry.checking;
    }
    const packets = createLivePackets();
    const text = createTimedAssistantText(session.client, threadId, row.provider_id, row.model);
    let pulling = false;
    let queued = false;
    // A state notification or a reconnect already requests a full snapshot.
    let reconciled = recovering;
    function checkCompletion(event: unknown) {
      const item = record(event);
      const seq = count(item?.seq);
      if (!reconciled && item?.threadId === threadId && item.type === 'turn/completed' &&
        isRootTurn(item) && seq !== null && (seen === undefined || seq > seen)) {
        reconciled = true;
        notify(new Set(['state']));
      }
    }
    const pull = async () => {
      if (!current()) { return; }
      queued = true;
      if (pulling) { return; }
      pulling = true;
      try {
        for (let page = 0; queued && current() && page < 12; page += 1) {
          queued = false;
          if (text.cursor === undefined) {
            // Find the active turn first. A long line can push its opening events out
            // of a newest page, and an idle chat requires no historical text scan.
            const recentTurns = await session.client.threads.events.list({ threadId, types: ['turn/started', 'turn/completed'],
              order: 'desc', limit: 10, signal: controller.signal });
            if (!current() || !array(recentTurns) || !recentTurns.length) { return; }
            const first = recentTurns.find(event => record(event)?.threadId === threadId && isRootTurn(event));
            if (!first) { return; }
            for (const event of recentTurns) {checkCompletion(event);}
            text.accept(first);
            if (typeof first === 'object' && 'type' in first && first.type === 'turn/completed') { continue; }
          }
          const cursor = text.cursor;
          if (cursor === undefined) { return; }
          const rows = await session.client.threads.events.list({ threadId, types: LIVE_TEXT_EVENTS,
            afterSeq: cursor, order: 'asc', limit: 100, signal: controller.signal });
          if (!current() || !array(rows)) { return; }
          let changed = false;
          for (const event of rows) {
            checkCompletion(event);
            const frame = record(event);
            const before = text.cursor;
            changed = text.accept(event) || changed;
            if (stream && before !== text.cursor && isRootTurn(event) && frame) {
              const sameTurn = record(frame.scope)?.turnId === stream.turn;
              if (sameTurn && frame.type === 'turn/input/accepted') {
                // A steering input can turn plain text into an aggregate. The
                // previous receipt no longer authorizes a live projection.
                if (stream.visible) {hide(stream);}
                resetStream();
              } else if (frame.type === 'turn/started' || (sameTurn && frame.type === 'turn/completed')) {resetStream();}
            }
          }
          const update = text.snapshot();
          if (changed && update) {
            let allowed = true;
            if (row.scope_revision) {
              if (stream?.turn !== update.turnId) {
                resetStream();
                const receipt = await streamReceipt(session.client, threadId, update.turnId, text.cursor ?? cursor,
                  controller.signal, text.requestModel);
                if (!current()) {return;}
                stream = { turn:update.turnId, receipt };
              }
              const entry = stream;
              allowed = await permitted(entry);
              if (!current() || stream !== entry) {return;}
              if (allowed) {entry.visible = true;}
              else if (!entry.receipt) {notify(new Set(['state']));}
            }
            if (allowed) {
              packets(update, packet => invalidate(id, packet));
              text.published();
            }
          }
          // A completed turn is always reconciled through the normal snapshot.
          if (changed && !update) { notify(new Set(['state'])); }
          queued ||= rows.length === 100 && text.cursor !== cursor;
        }
      } catch {
        queued = false;
        if (current()) { notify(); }
      } finally {
        pulling = false;
        if (queued && current()) { setTimeout(() => void pull(), 0); }
      }
    };
    const releaseChange = session.client.subscribe({ event: 'thread:changed', threadId, callback(event) {
      if (!current() || (event && typeof event === 'object' && 'id' in event && event.id !== undefined && event.id !== threadId)) { return; }
      const metadata = eventMetadata(event);
      if (!metadata) { reconciled = true; notify(); return; }
      const { types } = metadata;
      if (types.some((type) => typeof type === 'string' && LIVE_TEXT_EVENTS.includes(type))) { void pull(); }
      const changes = new Set<PaperChatChange>();
      let inTurn: boolean | undefined;
      if (metadata.status !== undefined && metadata.status !== status) {
        status = metadata.status;
        changes.add('state');
      }
      if (metadata.waiting !== undefined && metadata.waiting !== waiting) {
        waiting = metadata.waiting;
        changes.add('state');
        changes.add('interactions');
      }
      for (const type of types) {
        if (typeof type !== 'string' || type === 'item/agentMessage/delta') { continue; }
        if (STATE_EVENTS.has(type)) { changes.add('state'); inTurn = type === 'turn/started'; }
        else if (INTERACTION_EVENTS.has(type)) { changes.add('interactions'); }
        else if (type === 'turn/plan/updated' || type === 'item/plan/delta') { changes.add('plan'); }
        else { changes.add('steps'); }
      }
      if (metadata.status !== undefined) { watchDecisions(running(metadata.status)); }
      else if (inTurn !== undefined) { watchDecisions(inTurn); }
      if (changes.has('state')) {reconciled = true;}
      if (changes.size) { notify(changes); }
      else if (!types.length && metadata.waiting === undefined && metadata.status === undefined) { reconciled = true; notify(); }
    } });
    // The client repeats its last state to a new listener. Only a connection
    // that opens after this subscription can have missed events.
    let offline = false;
    const releaseConnection = session.client.subscribe({ event: 'realtime:connection', callback(event) {
      const state = record(event)?.state;
      if (!current() || typeof state !== 'string') {return;}
      if (state !== 'connected') {offline = true;}
      else if (offline) {reconnect();}
    } });
    active = { id, threadId, session, unsubscribe() { resetStream(); watchDecisions(false); controller.abort(); releaseConnection(); releaseChange(); } };
    watchDecisions(running(status));
    if (recovering) {notify();}
    void pull();
  }
  async function watch(id: string | null, seen?: number, recovering = false) {
    wanted = id;
    if (!recovering && active?.id === id && active.session === bootstrap.getSession()) {
      const previous = active;
      const fresh = await backend.request<BbChatBinding>('GET', '/kb/internal/bb/bindings/' + id).catch(() => null);
      if (previous !== active) {return;}
      if (fresh && fresh.chat_id === id && fresh.thread_id === previous.threadId && fresh.archived_at_ms === null
        && fresh.library_id === previous.session.libraryId && fresh.project_id === previous.session.projectId
        && fresh.host_id === previous.session.hostId) {
        configureWindow(previous.session.client, previous.threadId, fresh.model);
        return;
      }
    }
    detach();
    if (!id) {return;}
    const generation = revision;
    try {await connect(id, seen, recovering);}
    catch {
      if (revision === generation && wanted === id && bootstrap.getSession()) {
        reconnecting = setTimeout(reconnect, 2000);
        reconnecting.unref?.();
      }
    }
  }
  function reconnect() { void watch(wanted, undefined, true); }
  let lastSession = bootstrap.getSession();
  const unsubscribe = bootstrap.onSessionChanged?.(() => {
    const next = bootstrap.getSession();
    if (lastSession && lastSession !== next) {clocks.delete(lastSession.client);}
    lastSession = next;
    reconnect();
  });
  return { watch, stop() { wanted = null; unsubscribe?.(); detach(); } };
}

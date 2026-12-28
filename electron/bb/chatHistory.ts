import { createHash } from 'node:crypto';
import type { BbChatCursor, BbChatMessage, BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import { mergeBbChatMessages } from '../../frontend/src/kb/api/bbChatClient';
import type { BbBackend } from './backend';
import type { BbSession } from './bootstrap';
import type { BbChatBinding } from './chatBindings';
import { keptMessageText } from './chatContinuation';

type Session = Pick<BbSession, 'libraryId' | 'projectId' | 'hostId'>;
interface HistoryOptions {
  backend: BbBackend;
  bootstrap: { getSession(): Session | undefined; onSessionChanged(callback: () => void): () => void };
  read: (request: BbChatRequest) => Promise<BbChatResponse>;
  warn?: (message: string) => void;
  /** After an answer ends, its open page normally saves it first. */
  delayMs?: number;
  gapMs?: number;
}
/** `whole`: from before SKAZ kept questions, so BB has these too. */
interface OpenChat { chat_id: string; request_ids: Array<string>; whole: boolean }
interface Exchange { request_id: string; asked_at?: string; question?: string; text: string }

const PATH = '/kb/internal/bb/history';
const MAX_PAGES = 500;
const MAX_TEXT = 100_000;
const MAX_BATCH_TEXT = 1_000_000;
const MAX_BATCH = 100;

/** Questions of the time before receipts, each with everything answered until the next question. */
function withoutReceipts(rows: ReadonlyArray<BbChatMessage>): Array<Exchange> {
  const exchanges: Array<Exchange> = [];
  let open: Exchange | undefined;
  for (const message of rows) {
    if (message.role === 'user') {
      const question = message.bbRequestId || message.bbInputUnavailable ? '' : keptMessageText(message).slice(0, MAX_TEXT);
      open = question ? { request_id: message.id.replaceAll(/[^\w-]/gu, '-').slice(-128), asked_at: message.created_at, question, text: '' } : undefined;
      if (open) { exchanges.push(open); }
    } else if (open && message.role === 'assistant' && message.state === 'done' && !message.bbAssistant?.withheld) {
      open.text = [open.text, keptMessageText(message)].filter(Boolean).join('\n').slice(0, MAX_TEXT);
    }
  }
  return exchanges;
}

/** SKAZ keeps its own searchable copy of every question and answer. An answer reaches it when its page is open.
 * This fills in the others from BB: chats older than the copy and answers that ended out of sight.
 * It never starts BB and never keeps it awake. */
export function createBbChatHistory({ backend, bootstrap, read, warn, delayMs = 15_000, gapMs = 250 }: HistoryOptions) {
  const visited = new Map<string, string | null>();
  // A turn can finish outside the foreground list. Keep its native identity
  // only as long as its signature is retained for this session.
  const byThread = new Map<string, string>();
  const byChat = new Map<string, string>();
  function forget(id: string) {
    const thread = byChat.get(id);
    if (thread) {byThread.delete(thread);}
    byChat.delete(id);
    visited.delete(id);
  }
  let filling: string | undefined;
  let dirtied = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let again = false;
  let stopped = false;

  async function fill({ chat_id, request_ids, whole }: OpenChat, session: Session, valid: () => boolean) {
    const binding = await backend.request<BbChatBinding>('GET', `/kb/internal/bb/bindings/${chat_id}`);
    if (binding.chat_id !== chat_id || binding.library_id !== session.libraryId || binding.project_id !== session.projectId
      || binding.host_id !== session.hostId) { throw new Error('This chat belongs to another workspace.'); }
    if (!valid()) {return;}
    forget(chat_id);
    byThread.set(binding.thread_id, chat_id);
    byChat.set(chat_id, binding.thread_id);
    const wanted = new Map(request_ids.map(id => [id.toLowerCase(), id]));
    // A chat continued with another agent is read through its latest part.
    let source = chat_id;
    let before: BbChatCursor | undefined;
    let rows: Array<BbChatMessage> = [];
    const found = () => new Map(rows.flatMap(message => {
      const key = message.bbAssistant?.requestId?.toLowerCase();
      const id = key && wanted.get(key);
      return id && message.role === 'assistant' && message.state === 'done' && !message.bbAssistant?.withheld
        && !message.bbAssistant?.beforePartial && (message.bbOriginChatId ?? source) === chat_id ? [[id, message] as const] : [];
    }));
    // An answer stands below its question: once the question is reached, no older page can have it.
    const settled = () => new Set([...found().keys(), ...rows.flatMap(message => {
      const id = message.role === 'user' && message.bbRequestId && wanted.get(message.bbRequestId.toLowerCase());
      return id ? [id] : [];
    })]).size === wanted.size;
    for (let index = 0; index < MAX_PAGES; index++) {
      const page = await read({ op: 'snapshot', chatId: source, before });
      if (!valid()) { return; }
      if (page.kind === 'redirect' && source === chat_id && page.chatId !== chat_id) { source = page.chatId; continue; }
      if (page.kind !== 'snapshot') { throw new Error('This chat cannot be read.'); }
      rows = mergeBbChatMessages(page.chat.messages, rows);
      if (!page.older || (!whole && settled())) { break; }
      if (index === MAX_PAGES - 1 || JSON.stringify(page.older) === JSON.stringify(before)) { throw new Error('This chat cannot be read.'); }
      before = page.older;
    }
    const { thread_id, project_id, host_id, provider_id } = binding;
    const own = rows.filter(message => (message.bbOriginChatId ?? source) === chat_id);
    const ready: Array<Exchange> = [...(whole ? withoutReceipts(own) : []),
      ...[...found()].map(([request_id, message]) => ({ request_id, text: keptMessageText(message).slice(0, MAX_TEXT) }))];
    let answers: Array<Exchange> = [];
    let size = 0;
    const save = (partial: boolean) => backend.request('POST', PATH,
      { chat_id, thread_id, project_id, host_id, provider_id, answers, whole, partial });
    for (const exchange of ready) {
      const length = exchange.text.length + (exchange.question?.length ?? 0);
      if (!exchange.question && !exchange.text.trim()) { continue; }
      if (answers.length === MAX_BATCH || size + length > MAX_BATCH_TEXT) {
        if (!valid()) {return;}
        await save(true);
        answers = [];
        size = 0;
      }
      answers.push(exchange);
      size += length;
    }
    // While a turn runs, an earlier question may still get its answer: then none of them is closed yet.
    const running = rows.some(message => message.role === 'assistant' && message.state === 'streaming');
    if (!valid()) {return;}
    await save(running && wanted.size - found().size > 1);
  }

  async function run() {
    const session = bootstrap.getSession();
    if (!session) { return; }
    const valid = () => !stopped && session === bootstrap.getSession();
    let skip = 0;
    while (valid()) {
      const { chats } = await backend.request<{ chats: Array<OpenChat> }>('GET', skip ? PATH + '?skip=' + skip : PATH);
      let retained = 0;
      for (const chat of chats) {
        if (!valid()) { return; }
        const id = chat.chat_id;
        const signature = createHash('sha256').update(JSON.stringify([chat.whole, chat.request_ids])).digest('hex');
        const last = visited.get(id);
        if (last === null || last === signature) { retained++; continue; }
        filling = id;
        dirtied = false;
        try {
          await fill(chat, session, valid);
          if (valid() && !dirtied) {visited.set(id, signature);}
        } catch {
          if (!valid()) { return; }
          visited.set(id, null);
          retained++;
        } finally {filling = undefined;}
        if (visited.size > 50_000) {forget(visited.keys().next().value ?? '');}
        await new Promise(resolve => { setTimeout(resolve, gapMs); });
      }
      // Successful saves normally shrink the result set. Only advance past
      // rows we know remain. A stopped question may reappear on the next page.
      if (chats.length < 1000) {return;}
      skip += retained;
    }
  }

  function wake(answered?: string) {
    if (answered) {
      if (answered === filling) {dirtied = true;}
      if (visited.get(answered) !== null) {forget(answered);}
    }
    if (stopped) { return; }
    if (running) { again = true; return; }
    timer ??= setTimeout(() => {
      timer = undefined;
      running = run().catch(() => warn?.('Could not update the search over earlier chats.')).finally(() => {
        running = undefined;
        if (again) { again = false; wake(); }
      });
    }, delayMs);
    timer.unref?.();
  }
  const unsubscribe = bootstrap.onSessionChanged(() => { visited.clear(); byChat.clear(); byThread.clear(); wake(); });
  wake();
  return {
    wake,
    completed(chatId?: string, threadId?: string) {
      const id = chatId ?? (threadId && byThread.get(threadId));
      if (id) {wake(id);}
    },
    async stop() {
      stopped = true;
      unsubscribe();
      clearTimeout(timer);
      await running;
    },
  };
}

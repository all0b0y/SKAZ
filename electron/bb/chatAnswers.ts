import { createHash } from 'node:crypto';
import type { BbSession } from './bootstrap';
import type { BbChatBinding } from './chatBindings';
import type { BbAnswerInput, BbAnswerPresentation } from './chatTimeline';

interface Shown extends BbAnswerPresentation { stamp?: string }
interface Known { id: string; stamp: string }
interface Reply { answers: Array<Shown>; stale?: Array<string> }
interface Cached {
  owner: string;
  digest: string;
  stamp: string;
  shown: BbAnswerPresentation;
  size: number;
}

function owner(binding: BbChatBinding) {
  return JSON.stringify([binding.library_id, binding.chat_id, binding.thread_id, binding.project_id,
    binding.host_id, binding.provider_id, binding.scope_revision, binding.scope, binding.archived_at_ms]);
}

/** Parts never leave the main process a second time without a successful stamp check. */
export function createAnswerCache(getSession: () => BbSession | undefined) {
  const entries = new Map<string, Cached>();
  const pending = new Set<{ chatId: string; scope: string }>();
  let size = 0;
  let session: BbSession | undefined;

  function drop(key: string) {
    size -= entries.get(key)?.size ?? 0;
    entries.delete(key);
  }

  function clear() {
    entries.clear();
    pending.clear();
    size = 0;
    session = undefined;
  }

  function observe(chatId: string, binding: BbChatBinding | null) {
    if (session !== getSession() || (binding && session?.libraryId !== binding.library_id)) {clear();}
    session = getSession();
    const scope = binding && owner(binding);
    for (const ticket of pending) {
      if (ticket.chatId === chatId && ticket.scope !== scope) {pending.delete(ticket);}
    }
    for (const [key, entry] of entries) {
      if (key.startsWith(chatId + '/') && scope !== entry.owner) {drop(key);}
    }
  }

  async function resolve(binding: BbChatBinding, answers: Array<BbAnswerInput>,
    send: (fresh: Array<BbAnswerInput>, known?: Array<Known>) => Promise<Reply>) {
    observe(binding.chat_id, binding);
    const scope = owner(binding);
    const active = session;
    function checkCurrent() {
      if (!active || active !== getSession() || active !== session || active.libraryId !== binding.library_id
        || active.projectId !== binding.project_id || active.hostId !== binding.host_id || scope !== owner(binding)) {
        throw new Error('Chat changed during answer projection.');
      }
    }
    async function checkedSend(batch: Array<BbAnswerInput>, checks?: Array<Known>) {
      checkCurrent();
      const ticket = {chatId: binding.chat_id, scope};
      pending.add(ticket);
      try {
        const result = await send(batch, checks);
        checkCurrent();
        if (!pending.has(ticket)) {throw new Error('Answer permissions changed.');}
        return result;
      } finally {pending.delete(ticket);}
    }
    const prefix = binding.chat_id + '/';
    const digests = new Map<string, string>();
    const hits = new Map<string, Cached>();
    const fresh: Array<BbAnswerInput> = [];
    const known: Array<Known> = [];
    for (const answer of answers) {
      const { id, text, aliases } = answer;
      const digest = createHash('sha256').update(JSON.stringify([text, aliases])).digest('hex');
      digests.set(id, digest);
      const cached = entries.get(prefix + id);
      if (cached && cached.owner === scope && cached.digest === digest) {
        hits.set(id, cached);
        known.push({ id, stamp: cached.stamp });
      } else {
        drop(prefix + id);
        fresh.push(answer);
      }
    }
    const result = await checkedSend(fresh, known.length ? known : undefined);
    const stale = new Set(result.stale ?? hits.keys());
    const retry = answers.filter(({ id }) => hits.has(id) && stale.has(id));
    for (const { id } of retry) {hits.delete(id); drop(prefix + id);}
    const shown = retry.length ? [...result.answers, ...(await checkedSend(retry)).answers] : result.answers;
    checkCurrent();

    const output = new Map<string, BbAnswerPresentation>();
    for (const [id, hit] of hits) {
      if (entries.get(prefix + id) !== hit) {throw new Error('Chat changed during answer projection.');}
      entries.delete(prefix + id);
      entries.set(prefix + id, hit);
      output.set(id, structuredClone(hit.shown));
    }
    for (const answer of shown) {
      const { id, stamp } = answer;
      const digest = digests.get(id);
      if (!digest || hits.has(id)) {continue;}
      output.set(id, answer);
      drop(prefix + id);
      if (typeof stamp !== 'string' || !stamp || stamp.length > 256) {continue;}
      const length = JSON.stringify(answer).length;
      if (length > 4_000_000) {continue;}
      entries.set(prefix + id, { owner: scope, digest, stamp, shown: structuredClone(answer), size: length });
      size += length;
      while (entries.size > 256 || size > 4_000_000) {
        const oldest = entries.keys().next().value;
        if (!oldest) {break;}
        drop(oldest);
      }
    }
    return answers.flatMap(({ id }) => output.get(id) ?? []);
  }
  return { observe, resolve, clear };
}

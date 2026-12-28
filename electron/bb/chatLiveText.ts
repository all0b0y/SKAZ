import { createHash } from 'node:crypto';
import type { Hash } from 'node:crypto';
import type { BbLiveAssistantText } from '../../frontend/src/api/bbChat';

export const LIVE_TEXT_EVENTS = ['turn/started', 'turn/completed', 'turn/input/accepted', 'thread/compacted', 'item/started', 'item/agentMessage/delta', 'item/completed',
  'thread/tokenUsage/updated', 'thread/contextWindowUsage/updated'];
const MAX_ITEMS = 12;
const CHUNK = 32_768;

/** IPC sends unchanged prefixes only once. Each update includes every currently
 * visible fragment so the receiver can retire fragments no longer in the turn. */
export function createLivePackets() {
  return (update: BbLiveAssistantText, publish: (packet: BbLiveAssistantText) => void) => {
    const offsets = update.items.map(() => 0);
    let again: boolean;
    do {
      again = false;
      const items = update.items.map((item, index) => {
        const offset = offsets[index] ?? 0;
        let end = Math.min(item.text.length, offset + CHUNK);
        if (end < item.text.length && /[\uD800-\uDBFF]/u.test(item.text.charAt(end - 1))) { end--; }
        const position = (item.offset ?? 0) + offset;
        const part = { ...item, text: item.text.slice(offset, end), ...(position && { offset: position }) };
        if (end < item.text.length) { delete part.completedSeq; again = true; }
        offsets[index] = end;
        return part;
      });
      publish({ ...update, items });
    } while (again);
  };
}

type ItemText = BbLiveAssistantText['items'][number];
interface EventValue {
  threadId?: unknown; type?: unknown; seq?: unknown; createdAt?: unknown; scope?: unknown;
  turnId?: unknown; kind?: unknown; data?: unknown; item?: unknown; id?: unknown; text?: unknown;
  parentToolCallId?: unknown; itemId?: unknown; delta?: unknown;
}

function record(value: unknown): EventValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function identity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[|\r\n]/u.test(value) && !value.includes('\u0000');
}

function hasParent(value: EventValue): boolean {
  return value.parentToolCallId !== undefined && value.parentToolCallId !== null;
}

/** Reconstruct only accepted, root assistant items. No raw SDK event crosses into the renderer. */
export function createLiveAssistantText(threadId: string) {
  let cursor: number | undefined;
  let turnId: string | undefined;
  let lastTextAt: number | undefined;
  const items = new Map<string, ItemText | null>();
  const prefixes = new Map<string, Hash>();

  function accept(value: unknown): boolean {
    const e = record(value);
    const sequence = e?.seq;
    if (!e || e.threadId !== threadId || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence <= (cursor ?? -1)) { return false; }
    const scope = record(e.scope);
    if (scope?.kind !== 'turn' || !identity(scope.turnId)) {
      if (turnId !== undefined) { cursor = sequence; }
      return false;
    }
    const data = record(e.data);
    if (!data || hasParent(e) || hasParent(data)) {
      if (turnId !== undefined) { cursor = sequence; }
      return false;
    }
    cursor = sequence;
    if (e.type === 'turn/started') {
      turnId = scope.turnId;
      lastTextAt = undefined;
      items.clear();
      prefixes.clear();
      return false;
    }
    if (scope.turnId !== turnId) { return false; }
    if (e.type === 'turn/completed') {
      turnId = undefined;
      items.clear();
      prefixes.clear();
      return false;
    }
    if (e.type === 'item/started' || e.type === 'item/completed') {
      const item = record(data.item);
      if (item?.type !== 'agentMessage' || hasParent(item) || !identity(item.id)) { return false; }
      if (e.type === 'item/started') {
        if (items.has(item.id)) { return false; }
        if (items.size >= MAX_ITEMS) {
          const settled = [...items].find(([, entry]) => entry?.completedSeq !== undefined);
          if (!settled) { return false; }
          items.delete(settled[0]);
          prefixes.delete(settled[0]);
        }
        items.set(item.id, null);
        return false;
      }
      const previous = items.get(item.id);
      if (previous === undefined || previous?.completedSeq !== undefined) { return false; }
      if (!previous) {
        items.delete(item.id);
        if (typeof item.text !== 'string' || !item.text.trim() || typeof e.createdAt !== 'number'
          || !Number.isFinite(e.createdAt) || e.createdAt < 0 || e.createdAt > 8.64e15) { return false; }
        const fragmentId = `${threadId}:assistant:kind:assistant|turn:${turnId}|parent:root|item:${item.id}`;
        items.set(item.id, { fragmentId, text: item.text, firstSeq: sequence, lastSeq: sequence, completedSeq: sequence, createdAt: e.createdAt });
        lastTextAt = e.createdAt;
        return true;
      }
      const final = { ...previous, completedSeq: sequence };
      if (typeof item.text === 'string' && item.text.length) {
        // A provider can correct earlier text. Its completed payload is absolute.
        const offset = previous.offset ?? 0;
        const prefix = prefixes.get(item.id);
        const same = offset === 0 || (prefix && item.text.length >= offset &&
          createHash('sha256').update(item.text.slice(0, offset), 'utf16le').digest().equals(prefix.copy().digest()));
        if (!same) {delete final.offset; prefixes.delete(item.id);}
        final.text = same ? item.text.slice(offset) : item.text;
        if ((!same || final.text !== previous.text) && typeof e.createdAt === 'number' && Number.isFinite(e.createdAt)
          && e.createdAt >= 0 && e.createdAt <= 8.64e15) {lastTextAt = e.createdAt;}
      }
      items.set(item.id, final);
      return true;
    }
    if (e.type !== 'item/agentMessage/delta' || !identity(data.itemId) || typeof data.delta !== 'string' || !data.delta.length
      || typeof e.createdAt !== 'number' || !Number.isFinite(e.createdAt) || e.createdAt < 0 || e.createdAt > 8.64e15) { return false; }
    const previous = items.get(data.itemId);
    if (previous === undefined || previous?.completedSeq !== undefined) { return false; }
    // Pinned BB text identity is the same for active newline-prefix rows and completed rows.
    const fragmentId = `${threadId}:assistant:kind:assistant|turn:${turnId}|parent:root|item:${data.itemId}`;
    lastTextAt = e.createdAt;
    items.set(data.itemId, { fragmentId, ...(previous?.offset && { offset: previous.offset }), text: (previous?.text ?? '') + data.delta,
      firstSeq: previous?.firstSeq ?? sequence, lastSeq: sequence, createdAt: previous?.createdAt ?? e.createdAt });
    return true;
  }

  return {
    get cursor() { return cursor; },
    accept,
    published() {
      // This is called after all packets have been delivered to the sender.
      // A constant-size digest distinguishes a final correction from an
      // absolute completion that merely repeats what the window already has.
      for (const [id, entry] of items) {
        if (entry && entry.text.length && (entry.offset || entry.text.trim())) {
          const hash = prefixes.get(id) ?? createHash('sha256');
          prefixes.set(id, hash.update(entry.text, 'utf16le'));
          items.set(id, { ...entry, offset: (entry.offset ?? 0) + entry.text.length, text: '' });
        }
      }
    },
    snapshot(): BbLiveAssistantText | undefined {
      if (!turnId) { return undefined; }
      const visible = [...items.values()].filter((item): item is ItemText => item !== null && (!!item.offset || item.text.trim().length > 0));
      return visible.length ? { turnId, lastTextAt, items: visible } : undefined;
    },
  };
}

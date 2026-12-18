import type { BbLiveAssistantText } from '../../frontend/src/api/bbChat';

export const LIVE_TEXT_EVENTS = ['turn/started', 'turn/completed', 'item/started', 'item/agentMessage/delta', 'item/completed'];
const MAX_ITEMS = 12;
const MAX_ITEM_TEXT = 32_768;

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
  const items = new Map<string, ItemText | null>();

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
    if (!data || hasParent(data)) {
      if (turnId !== undefined) { cursor = sequence; }
      return false;
    }
    cursor = sequence;
    if (e.type === 'turn/started') {
      turnId = scope.turnId;
      items.clear();
      return false;
    }
    if (scope.turnId !== turnId) { return false; }
    if (e.type === 'turn/completed') {
      turnId = undefined;
      items.clear();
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
        }
        items.set(item.id, null);
        return false;
      }
      const previous = items.get(item.id);
      if (!previous || previous.completedSeq !== undefined) { return false; }
      const finalText = typeof item.text === 'string' && item.text.length ? item.text : previous.text;
      items.set(item.id, { ...previous, completedSeq: sequence, text: finalText.slice(0, MAX_ITEM_TEXT) });
      return true;
    }
    if (e.type !== 'item/agentMessage/delta' || !identity(data.itemId) || typeof data.delta !== 'string' || !data.delta.length
      || typeof e.createdAt !== 'number' || !Number.isFinite(e.createdAt) || e.createdAt < 0 || e.createdAt > 8.64e15) { return false; }
    const previous = items.get(data.itemId);
    if (previous === undefined || previous?.completedSeq !== undefined || (previous?.text.length ?? 0) >= MAX_ITEM_TEXT) { return false; }
    // Pinned BB text identity is the same for active newline-prefix rows and completed rows.
    const fragmentId = `${threadId}:assistant:kind:assistant|turn:${turnId}|parent:root|item:${data.itemId}`;
    items.set(data.itemId, { fragmentId, text: ((previous?.text ?? '') + data.delta).slice(0, MAX_ITEM_TEXT),
      firstSeq: previous?.firstSeq ?? sequence, lastSeq: sequence, createdAt: previous?.createdAt ?? e.createdAt });
    return true;
  }

  return {
    get cursor() { return cursor; },
    accept,
    snapshot(): BbLiveAssistantText | undefined {
      if (!turnId) { return undefined; }
      const visible = [...items.values()].filter((item): item is ItemText => item !== null && item.text.trim().length > 0);
      return visible.length ? { turnId, items: visible } : undefined;
    },
  };
}

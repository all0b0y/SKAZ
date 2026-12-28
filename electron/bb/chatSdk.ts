import type { PlanStep } from '../../frontend/src/api/bbPlan';
import type { BbJson } from './client';

// The runtime owns BBSdk construction. This is the subset used by chat.
export interface ChatSdkPicture {
  type: 'localImage';
  /** Absolute path of SKAZ's own copy. The engine reads it when the message starts. */
  path: string;
  visibility: 'agent-only';
  text?: undefined;
}
export type ChatSdkPrompt = ChatSdkText | ChatSdkPicture;
export interface ChatSdkText {
  type: 'text';
  text: string;
  visibility?: 'agent-only';
  mentions?: Array<{start:number; end:number; resource:{kind:'section'; sectionId:string; label:string}}>;
}
interface Execution {
  model?: string;
  reasoningLevel?: string;
  permissionMode: 'accept-edits';
}
export interface ChatSdkThread {
  id: string;
  projectId: string;
  providerId: string;
  title: string | null;
  visibility?: 'visible' | 'hidden';
  archivedAt?: number | null;
  deletedAt?: number | null;
  titleFallback?: string | null;
  status: string;
  createdAt: number;
  updatedAt: number;
  pinnedAt: number | null;
  lastReadAt?: number | null;
  latestAttentionAt?: number;
  hasPendingInteraction?: boolean;
  failedTurn?: { turnRequestId: string; inputAccepted: boolean; retryQueued: boolean } | null;
}
export interface ChatSdkQueueItem {
  id: string;
  content: Array<{ type: string; text?: string; visibility?: string }>;
  updatedAt: number;
  createdAt: number;
  sendAt: number | null;
}
export interface ChatSdkTimeline {
  pendingTodos?: { sourceSeq: number; updatedAt: number; items: Array<PlanStep>; turnId?: string | null } | null;
  rows: Array<unknown>;
  maxSeq: number;
  timelinePage: { olderCursor: { anchorSeq: number; anchorId: string } | null };
}
interface ByThread { threadId: string }
interface ByQueue extends ByThread { queuedMessageId: string }
interface ChatSdkEvent {
  parentToolCallId?: string;
  createdAt?: number;
  type: string;
  data: unknown;
  threadId?: string;
  seq?: number;
  scope?: { kind: string; turnId?: string };
}
export interface BbChatSdk {
  threads: {
    spawn(input: Execution & { projectId: string; providerId: string; input: Array<ChatSdkPrompt>; title: string;
      environment: { type: 'host'; hostId: string; workspace: { type: 'unmanaged'; path: string } };
      visibility: 'hidden'; sendAt: number }): Promise<ChatSdkThread>;
    send(input: ByThread & Execution & { input: Array<ChatSdkPrompt>; mode: 'queue-if-active' | 'steer'; sendAt?: number }): Promise<{
      delivery: 'sent' | 'queued'; queuedMessage?: ChatSdkQueueItem;
    }>;
    list(input: { projectId: string; includeHidden?: boolean; threadIds?: Array<string>; limit: number; offset?: number }): Promise<Array<ChatSdkThread>>;
    search(input: { query: string; limitPerGroup: number }): Promise<{
      active: { results: Array<{ thread: ChatSdkThread }> }; archived: { results: Array<{ thread: ChatSdkThread }> };
    }>;
    get(input: ByThread): Promise<ChatSdkThread>;
    unarchive?(input: ByThread): Promise<BbJson>;
    defaultExecutionOptions(input: ByThread): Promise<{ model: string; reasoningLevel: string } | null>;
    update(input: ByThread & { title?: string; visibility?: 'visible'; model?: string | null; reasoningLevel?: string | null }): Promise<ChatSdkThread>;
    timeline(input: ByThread & { beforeAnchorSeq?: number; beforeAnchorId?: string; includeNestedRows: boolean; segmentLimit: number }): Promise<ChatSdkTimeline>;
    stop(input: ByThread): Promise<{ ok: true; status: string }>;
    retry(input: ByThread & { turnRequestId: string }): Promise<{ ok: true; delivery: 'sent' | 'queued'; turnRequestId: string; attempt: number }>;
    pin(input: ByThread): Promise<ChatSdkThread>;
    unpin(input: ByThread): Promise<ChatSdkThread>;
    markRead(input: ByThread): Promise<ChatSdkThread>;
    /** The agent swaps its earlier messages for a summary. BB refuses while a turn runs and for agents without it. */
    compact?(input: ByThread): Promise<{ ok: true; progress: string }>;
    events: { list(input: ByThread & { order: 'asc' | 'desc'; limit: number; afterSeq?: number; beforeSeq?: number;
      types: ReadonlyArray<'system/thread/interrupted' | 'turn/started' | 'client/turn/requested' | 'turn/completed' | 'turn/input/accepted'
        | 'item/completed' | 'thread/compacted' | 'thread/contextWindowUsage/updated' | 'thread/tokenUsage/updated'> }): Promise<Array<ChatSdkEvent>> };
    interactions?: { list(input: ByThread): Promise<Array<{ status: string }>> };
    queuedMessages: {
      list(input: ByThread): Promise<Array<ChatSdkQueueItem>>;
      update(input: ByQueue & { expectedUpdatedAt: number; input: Array<ChatSdkPrompt>; sendAt?: null }): Promise<ChatSdkQueueItem>;
      send(input: ByQueue & { mode: 'auto' | 'steer' }): Promise<{ delivery: 'sent' | 'queued' }>;
      delete(input: ByQueue): Promise<{ ok: true }>;
    };
  };
}

interface RawChatThreads {
  spawn?: unknown; send?: unknown; list?: unknown; search?: unknown; get?: unknown;
  defaultExecutionOptions?: unknown; update?: unknown; timeline?: unknown;
  stop?: unknown; retry?: unknown; pin?: unknown; unpin?: unknown; markRead?: unknown;
  events?: unknown; interactions?: unknown; queuedMessages?: unknown;
}

function threadArea(value: unknown): value is RawChatThreads {
  return value !== null && typeof value === 'object';
}

function listing(value: unknown): value is { list: unknown } {
  return value !== null && typeof value === 'object' && 'list' in value && typeof value.list === 'function';
}

export function hasBbChatSdk(sdk: unknown): sdk is BbChatSdk {
  if (sdk === null || typeof sdk !== 'object' || !('threads' in sdk) || !threadArea(sdk.threads)) { return false; }
  const area = sdk.threads;
  const queue = area.queuedMessages;
  return [area.spawn, area.send, area.list, area.search, area.get, area.defaultExecutionOptions, area.update, area.timeline,
    area.stop, area.retry, area.pin, area.unpin, area.markRead].every((method) => typeof method === 'function')
    && listing(area.events) && listing(area.interactions) && listing(queue)
    && 'update' in queue && typeof queue.update === 'function'
    && 'send' in queue && typeof queue.send === 'function'
    && 'delete' in queue && typeof queue.delete === 'function';
}

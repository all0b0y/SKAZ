import type { AgentPlan } from './bbPlan';
import type { KbChat, KbChatExport, KbChatSummary, KbChatSearchRulesUpdate, KbMessage, KbMessageInput, KbOpenContext, KbSavedAnalysis } from './kb/types.gen';

export type BbChatProvider = 'codex' | 'acp-hermes-agent' | 'acp-opencode';
export type BbChatScope = { kind: 'all' }
  | { kind: 'session'; material_id: string }
  | { kind: 'material'; material_id: string }
  | { kind: 'group'; folder_id: string }
  | { kind: 'finding'; finding_id: string };
export interface BbChatCursor { anchorSeq: number; anchorId: string }

export interface BbChatMessageFragment {
  id: string;
  callId?: string;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  partStart: number;
  partEnd: number;
}

/** Cumulative, top-level prose observed for one foreground native turn. */
export interface BbLiveAssistantText {
  turnId: string;
  items: ReadonlyArray<{
    fragmentId: string;
    text: string;
    firstSeq: number;
    lastSeq: number;
    createdAt: number;
    completedSeq?: number;
  }>;
}

export interface BbChatAssistant {
  turnId: string;
  plan?: AgentPlan;
  fragments: Array<BbChatMessageFragment>;
  beforePartial?: boolean;
}

export type BbChatMessage = KbMessage & { bbAssistant?: BbChatAssistant };
export type BbChatSnapshot = { plan?: AgentPlan } & Omit<KbChat, 'messages'> & { messages: Array<BbChatMessage> };

export interface BbChatSend {
  op: 'send';
  requestId: string;
  chatId?: string;
  input: KbMessageInput;
  context: KbOpenContext;
  providerId?: BbChatProvider;
  model?: string | null;
  reasoning?: string | null;
  scope?: BbChatScope;
  mode?: 'auto' | 'steer';
  searchRules?: KbChatSearchRulesUpdate;
}

export type BbChatRequest = BbChatSend
  | { op: 'list'; search?: string; includeArchived?: boolean }
  | { op: 'snapshot'; chatId: string; before?: BbChatCursor }
  | { op: 'queue' | 'stop' | 'archive' | 'restore' | 'markRead'; chatId: string }
  | { op: 'retry'; chatId: string; messageId: string }
  | { op: 'configure'; chatId: string; model?: string | null; reasoning?: string | null }
  | { op: 'rename'; chatId: string; title: string }
  | { op: 'pin'; chatId: string; pinned: boolean }
  | { op: 'fork'; chatId: string; requestId: string; messageId?: string }
  | { op: 'queueDelete' | 'queueSend'; chatId: string; queuedId: string }
  | { op: 'saveAnswer'; chatId: string; messageId: string; pageId?: string }
  | { op: 'saveChat'; chatId: string }
  | { op: 'deleteArchived'; chatId: string; confirmed: true }
  | { op: 'export'; chatId: string; format: KbChatExport['format'] };

export interface BbChatQueueItem { id: string; text: string; createdAt: number }
export type BbChatResponse =
  | { kind: 'snapshot'; source: 'bb' | 'archive'; chat: BbChatSnapshot; older: BbChatCursor | null; archived: boolean;
    retryMessageId?: string }
  | { kind: 'list'; chats: Array<KbChatSummary>; boundChatIds: Array<string> }
  | { kind: 'sent'; chatId: string; requestId: string; delivery: 'sent' | 'queued' | 'uncertain' }
  | { kind: 'queue'; items: Array<BbChatQueueItem> }
  | { kind: 'done'; delivery?: 'sent' | 'queued' }
  | { kind: 'saved'; page: KbSavedAnalysis }
  | ({ kind: 'export' } & KbChatExport)
  | { kind: 'forked'; chatId: string }
  | { kind: 'adoptable'; chatId: string; title: string; scope: BbChatScope }
  | { kind: 'legacy'; chatId: string }
  | { kind: 'error'; code: string; message: string; retainRequestId?: true };

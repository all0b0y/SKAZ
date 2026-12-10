import type { KbChat, KbChatSummary, KbChatSearchRulesUpdate, KbMessageInput, KbOpenContext, KbSavedAnalysis } from './kb/types.gen';

export type BbChatProvider = 'codex' | 'acp-hermes-agent' | 'acp-opencode';
export type BbChatScope = { kind: 'all' }
  | { kind: 'session'; material_id: string }
  | { kind: 'material'; material_id: string }
  | { kind: 'group'; folder_id: string }
  | { kind: 'finding'; finding_id: string };
export interface BbChatCursor { anchorSeq: number; anchorId: string }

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
  | { op: 'queue' | 'retry' | 'stop' | 'archive' | 'restore' | 'markRead'; chatId: string }
  | { op: 'configure'; chatId: string; model?: string | null; reasoning?: string | null }
  | { op: 'rename'; chatId: string; title: string }
  | { op: 'pin'; chatId: string; pinned: boolean }
  | { op: 'fork'; chatId: string; requestId: string; throughSeq?: number }
  | { op: 'queueDelete' | 'queueSend'; chatId: string; queuedId: string }
  | { op: 'saveAnswer'; chatId: string; messageId: string }
  | { op: 'saveChat'; chatId: string }
  | { op: 'deleteArchived'; chatId: string; confirmed: true }
  | { op: 'export'; chatId: string; format: 'markdown' };

export interface BbChatQueueItem { id: string; text: string; createdAt: number }
export type BbChatResponse =
  | { kind: 'snapshot'; source: 'bb' | 'archive'; chat: KbChat; older: BbChatCursor | null; archived: boolean }
  | { kind: 'list'; chats: Array<KbChatSummary>; boundChatIds: Array<string> }
  | { kind: 'sent'; chatId: string; requestId: string; delivery: 'sent' | 'queued' | 'uncertain' }
  | { kind: 'queue'; items: Array<BbChatQueueItem> }
  | { kind: 'done' }
  | { kind: 'saved'; page: KbSavedAnalysis }
  | { kind: 'export'; file_name: string; markdown: string }
  | { kind: 'forked'; chatId: string }
  | { kind: 'adoptable'; chatId: string; title: string; scope: BbChatScope }
  | { kind: 'legacy'; chatId: string }
  | { kind: 'error'; code: string; message: string; retainRequestId?: true };

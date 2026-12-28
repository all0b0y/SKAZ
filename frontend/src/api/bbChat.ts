import { planQuestion } from './bbPlan';
import type { AgentPlan } from './bbPlan';
import type { BbProviderEngine } from './bbProviders';
import type { KbChat, KbChatExport, KbChatSummary, KbChatSearchRulesUpdate, KbMessage, KbMessageInput, KbOpenContext, KbSavedAnalysis } from './kb/types.gen';

export type BbChatProvider = 'codex' | 'acp-hermes-agent' | 'acp-opencode';
/** A separate sequence range for each older provider segment. */
export const BB_HISTORY_RANGE = 2 ** 36;
/** Generate a one-line title for a new conversation. */
export function bbQuestionTitle(text: string): string {
  return planQuestion(text).text.replaceAll(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() || 'Chat';
}
export type BbChatScope = { kind: 'all' }
  | { kind: 'session'; material_id: string }
  | { kind: 'material'; material_id: string }
  | { kind: 'group'; folder_id: string }
  | { kind: 'finding'; finding_id: string }
  /** The specialist of one Explore topic. */
  | { kind: 'topic'; topic_id: string }
  /** The main agent of Explore. */
  | { kind: 'explore' };
export interface BbChatCursor {
  anchorSeq: number; anchorId: string; segmentId?: string;
  /** For a cut inside a native segment, repeat its SDK page and stop at the named row. */
  native?: { anchorSeq: number; anchorId: string } | null;
}

export interface BbChatMessageFragment {
  id: string;
  callId?: string;
  /** Wall-clock bounds of the invocation, including a possible approval wait. */
  startedAt?: number;
  completedAt?: number;
  phase?: 'commentary' | 'final';
  sourceSeqStart: number;
  sourceSeqEnd: number;
  /** Present only during a live preview. Match a cumulative delta before reusing checked parts. */
  liveText?: string;
  partStart: number;
  partEnd: number;
}

/** Cumulative, top-level prose observed for one foreground native turn. */
export interface BbLiveAssistantText {
  turnId: string;
  withheld?: boolean;
  actionAt?: number;
  /** Wall time of the last accepted prose change. Preserved on replay. */
  lastTextAt?: number;
  items: ReadonlyArray<{
    fragmentId: string;
    /** Preserve this many UTF-16 units from the previous fragment before appending text. */
    offset?: number;
    text: string;
    firstSeq: number;
    lastSeq: number;
    createdAt: number;
    completedSeq?: number;
  }>;
}

/** One time the agent swapped its earlier messages for a summary. The messages themselves stay in the chat. */
export interface BbCompaction {
  id: string;
  state: 'running' | 'done' | 'skipped' | 'stopped' | 'failed';
  /** SKAZ or the agent started it, not the user. */
  auto: boolean;
  /** How full the context was before, and with the first answer after, in percent. Only what the agent reported. */
  from?: number;
  to?: number;
  error?: string;
}

export type BbLocalEvidence = { matched: number; read: number; failed: boolean; partial: boolean; verified: boolean };

export interface BbChatAssistant {
  bbLocalEvidence?: BbLocalEvidence;
  withheld?: boolean;
  withheldReason?: 'sources';
  replaced?: boolean;
  requestId?: string;
  turnId: string;
  /** A later user request accepted into an already running native turn. */
  inputSeq?: number;
  /** Native turn events in epoch milliseconds. A failed or stopped turn has no completion stamp. */
  startedAt?: number;
  completedAt?: number;
  plan?: AgentPlan;
  fragments: Array<BbChatMessageFragment>;
  beforePartial?: boolean;
}

export type BbChatMessage = KbMessage & {
  bbRequestId?: string;
  /** Original request sequence for a queued question accepted into an existing native turn. */
  bbInputSeq?: number;
  bbOriginChatId?: string;
  bbNativeId?: string;
  bbReplyTo?: string;
  bbFiles?: Array<{id: string; name: string}>;
  bbInputUnavailable?: boolean;
  bbPlanNote?: string;
  bbAssistant?: BbChatAssistant;
  /** Compactions that happened right after this message. */
  bbCompactions?: Array<BbCompaction>;
};
export type BbChatSnapshot = { plan?: AgentPlan; chainIds?: Array<string>;
  /** Picker only. An entry with no model needs an explicit choice when returning to this agent. */
  chainChoices?: Partial<Record<BbProviderEngine, Pick<KbChat, 'model' | 'effort'>>>;
  /** The agent can compact its context when asked. */
  canCompact?: true;
  /** A compaction is running: the agent is busy, but it is not answering. */
  compacting?: true } & Omit<KbChat, 'messages'> & { messages: Array<BbChatMessage> };

export interface BbChatSend {
  op: 'send';
  requestId: string;
  libraryId?: string;
  /** null means the profile had no account revision when the user confirmed. */
  accountRevision?: string | null;
  startedAt?: number;
  chatId?: string;
  input: KbMessageInput & { reader_anchor?: string; sources_revision?: string };
  context: KbOpenContext;
  providerId?: BbChatProvider;
  model?: string | null;
  reasoning?: string | null;
  scope?: BbChatScope;
  mode?: 'auto' | 'steer';
  searchRules?: KbChatSearchRulesUpdate;
}

export type BbSourcePreview = { kind: 'sources'; pictures_over_limit?: number; sources: Array<{ kind: 'mention' | 'attachment' | 'quote'; index: number;
  state: 'included' | 'partial' | 'unavailable' | 'omitted'; reason?: string; from_seg?: number;
  start_char?: number; useful_chars?: number; packet_chars?: number }>; revision?: string; requires_visual: boolean; can_text_only: boolean };
export type BbPreviewRequest = Omit<BbChatSend, 'op' | 'requestId' | 'startedAt' | 'libraryId' | 'accountRevision'> & { op: 'previewSources' };

export type BbChatRequest = BbChatSend | BbPreviewRequest
  | { op: 'cancelSend'; requestId: string }
  | { op: 'list'; search?: string; includeArchived?: boolean; limit?: number; offset?: number }
  | { op: 'previewContinuation'; chatId: string; sharedFiles?: Array<string> }
  | { op: 'continueWith'; chatId: string; requestId: string; providerId: BbChatProvider; model?: string | null;
      reasoning?: string | null; version: string; includeHistory: boolean; sharedFiles?: Array<string>; accountRevision?: string | null }
  | { op: 'snapshot'; chatId: string; before?: BbChatCursor }
  | { op: 'queue' | 'archive' | 'restore' | 'markRead'; chatId: string }
  | { op: 'compact'; chatId: string }
  | { op: 'stop'; chatId: string; requestId?: string }
  | { op: 'retry'; chatId: string; messageId: string }
  | { op: 'configure'; chatId: string; providerId?: BbChatProvider; model?: string | null; reasoning?: string | null }
  | { op: 'rename'; chatId: string; title: string }
  | { op: 'pin'; chatId: string; pinned: boolean }
  | { op: 'queueDelete' | 'queueSend'; chatId: string; queuedId: string }
  | { op: 'saveAnswer'; chatId: string; messageId: string; pageId?: string }
  | { op: 'saveChat'; chatId: string }
  | { op: 'deleteArchived'; chatId: string; confirmed: true }
  | { op: 'export'; chatId: string; format: KbChatExport['format'] };

export interface BbChatQueueItem { id: string; text: string; createdAt: number }
export type BbChatResponse =
  | { kind: 'sendCancelled' }
  | { kind: 'snapshot'; source: 'bb' | 'archive'; chat: BbChatSnapshot; older: BbChatCursor | null; archived: boolean;
    /** No unchecked answer is included. Retry the page before displaying it. */
    readError?: 'BB_RECEIPTS_UNAVAILABLE';
    retryMessageId?: string;
    /** The conversation belongs to Explore: to the topic, or to the main agent when there is none. */
    explore?: { topicId?: string } }
  | { kind: 'list'; chats: Array<KbChatSummary>; boundChatIds: Array<string>; total?: number; incompleteSearch?: boolean }
  | { kind: 'continuation'; version: string; text: string; files?: Array<{ id: string; name: string }>; plainVersion?: string }
  | BbSourcePreview
  | { kind: 'sent'; chatId: string; requestId: string; delivery: 'sent' | 'queued' | 'uncertain' }
  | { kind: 'queue'; items: Array<BbChatQueueItem> }
  | { kind: 'redirect'; chatId: string }
  | { kind: 'done'; chainIds?: Array<string>; delivery?: 'sent' | 'queued' }
  | { kind: 'saved'; page: KbSavedAnalysis }
  | ({ kind: 'export'; canvasTurns?: Array<{chatId: string; turnId: string}> } & KbChatExport)
  | { kind: 'forked'; chatId: string }
  | { kind: 'adoptable'; chatId: string; title: string; scope: BbChatScope; provider_id?: BbChatProvider; model?: string | null; effort?: string | null }
  | { kind: 'legacy'; chatId: string }
  | { kind: 'error'; code: string; message: string; retainRequestId?: true };

import type { BbChatProvider, BbChatScope, BbChatSend, BbPreviewRequest, BbSourcePreview } from '../../frontend/src/api/bbChat';
import type { KbChat, KbChatSearchRulesUpdate, KbCitation, KbDiscussFinding, KbMessageInput, KbOpenContext, KbStudyPart } from '../../frontend/src/api/kb/types.gen';
import type { BbAnswerInput, BbAnswerPresentation, BbSourceRef } from './chatTimeline';

export interface BbChatTuple {
  chat_id: string;
  thread_id: string;
  project_id: string;
  host_id: string;
  provider_id: BbChatProvider;
}
export interface BbChatBinding extends BbChatTuple {
  scope: BbChatScope;
  scope_revision: string;
  archived_at_ms: number | null;
  title: string;
  title_auto?: boolean;
  model: string | null;
  effort?: string | null;
  continuation?: boolean;
  continuation_leaf_id?: string | null;
  parent_chat_id?: string | null;
  expected_parent_scope_revision?: string | null;
  include_history?: boolean; shared_files?: Array<string>;
  continuation_version?: string | null;
  library_id: string;
  discuss_finding?: KbDiscussFinding | null;
  recording_material_id?: string | null;
}
export type PreparedInput = string | {text:string; question?:string; evidence?:string; pictures?:Array<string>} | null;
export interface BbChatBindings {
  find(chatId: string): Promise<BbChatBinding | null>;
  adoption?(chatId: string): Promise<{ title: string; scope: BbChatScope; provider_id?: BbChatProvider;
    model?: string | null; effort?: string | null } | null>;
  list(): Promise<Array<BbChatBinding>>;
  bind(tuple: BbChatTuple & { title: string; title_auto?: boolean; scope: BbChatScope; model?: string; effort?: string | null;
    continuation?: boolean; include_history?: boolean; shared_files?: Array<string>; continuation_version?: string; search_rules?: KbChatSearchRulesUpdate;
    parent_chat_id?: string; expected_parent_scope_revision?: string; expected_library_id?: string }): Promise<BbChatBinding>;
  authorize(binding: BbChatBinding, renewal?: boolean): Promise<void>;
  grantExpired?(binding: BbChatBinding): boolean;
  hasPendingDecision?(binding: BbChatBinding): Promise<boolean>;
  retireGrant?(binding: BbChatBinding): void;
  /** SKAZ's standing rules, as the agent of this chat got them when its session started. */
  rules?(binding: BbChatBinding): string | undefined;
  dispatched(binding: BbChatBinding, messageId: string): Promise<void>;
  archive(binding: BbChatBinding): Promise<void>;
  restore(binding: BbChatBinding): Promise<void>;
  syncChat?(chatId: string, update: { title?: string; configure?: boolean; model?: string | null; effort?: string | null;
    provider_id?: BbChatProvider }): Promise<void>;
  preview?(request: BbPreviewRequest): Promise<BbSourcePreview>;
  inputs?(binding: BbChatBinding, requestIds: Array<string>): Promise<{
    inputs: Record<string, KbMessageInput>; withheld?: Array<string>; changed?: Array<string>; study_ids?: Record<string, Array<string>>;
    files?: Record<string, Array<{id: string; name: string}>>;
  }>;
  recompose?(binding: BbChatBinding, requestId: string): Promise<{ input: KbMessageInput; context: KbOpenContext } | null>;
  cancelQueued?(binding: BbChatBinding, requestId: string): Promise<void>;
  releaseProfile?(binding: BbChatBinding, requestId: string): Promise<string>;
  checkDispatch?(binding: BbChatBinding, requestId: string, profile?: string, question?: string,
    prepared?: string): Promise<void>;
  completed?(binding: BbChatBinding, requestId: string, answerId: string, text: string): Promise<void>;
  resolveAnswerParts?(binding: BbChatBinding, answers: Array<BbAnswerInput>): Promise<ReadonlyArray<BbAnswerPresentation>>;
  resolveSources(binding: BbChatBinding, refs: Array<BbSourceRef>): Promise<Array<KbCitation>>;
  visibleActivity?(binding: BbChatBinding, refs: Array<{ material_id: string; seg?: number }>): Promise<Array<number>>;
  /** Study notes for decks and tests this chat's agent made or showed; another chat's ids are left out. */
  studyParts?(binding: BbChatBinding, studyIds: Array<string>, titles?: Array<string>): Promise<Array<KbStudyPart>>;
  legacySnapshot?(chatId: string): Promise<KbChat | null>;
  /** Returns scoped SKAZ context as data for the provider. */
  compose?(binding: BbChatBinding, request: BbChatSend, options?: {contextReset?: boolean}): Promise<PreparedInput>;
}

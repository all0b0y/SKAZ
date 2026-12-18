import type { BbChatProvider, BbChatScope, BbChatSend } from '../../frontend/src/api/bbChat';
import type { KbChat, KbChatSearchRulesUpdate, KbCitation, KbDiscussFinding, KbStudyPart } from '../../frontend/src/api/kb/types.gen';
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
  model: string | null;
  library_id: string;
  discuss_finding?: KbDiscussFinding | null;
  recording_material_id?: string | null;
}
export interface BbChatBindings {
  find(chatId: string): Promise<BbChatBinding | null>;
  adoption?(chatId: string): Promise<{ title: string; scope: BbChatScope } | null>;
  list(): Promise<Array<BbChatBinding>>;
  bind(tuple: BbChatTuple & { title: string; scope: BbChatScope; model?: string; search_rules?: KbChatSearchRulesUpdate;
    parent_chat_id?: string; expected_parent_scope_revision?: string; expected_library_id?: string }): Promise<BbChatBinding>;
  authorize(binding: BbChatBinding): Promise<void>;
  dispatched(binding: BbChatBinding, messageId: string): Promise<void>;
  archive(binding: BbChatBinding): Promise<void>;
  restore(binding: BbChatBinding): Promise<void>;
  syncChat?(chatId: string, update: { title?: string; configure?: boolean; model?: string | null; reasoning?: string | null }): Promise<void>;
  resolveAnswerParts?(binding: BbChatBinding, answers: Array<BbAnswerInput>): Promise<ReadonlyArray<BbAnswerPresentation>>;
  resolveSources(binding: BbChatBinding, refs: Array<BbSourceRef>): Promise<Array<KbCitation>>;
  visibleActivity?(binding: BbChatBinding, refs: Array<{ material_id: string; seg?: number }>): Promise<Array<number>>;
  /** Study notes for decks and tests this chat's agent made or showed; another chat's ids are left out. */
  studyParts?(binding: BbChatBinding, studyIds: Array<string>, titles?: Array<string>): Promise<Array<KbStudyPart>>;
  legacySnapshot?(chatId: string): Promise<KbChat | null>;
  /** Returns scoped SKAZ context as data for the provider. */
  compose?(binding: BbChatBinding, request: BbChatSend): Promise<string | null>;
}

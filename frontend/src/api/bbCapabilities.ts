import type { KbTestPlan, KbWebSearchPart } from './kb/types.gen';

// Renderer-safe contracts for Electron main. BB thread IDs stay in main.
export type BbNativeDecision = 'allow_once' | 'allow_chat' | 'deny';
export type BbNativeApprovalKind = 'command' | 'file_change' | 'tool_use' | 'plan' | 'permission_grant';

export interface BbNativeQuestion {
  id: string;
  prompt: string;
  multiSelect: boolean;
  allowFreeText: boolean;
  required: boolean;
  options: ReadonlyArray<{ value: string; label: string; description?: string }>;
}

export interface BbNativeAnswer {
  questionId: string;
  selected: ReadonlyArray<string>;
  freeText?: string;
}

export type BbNativeInteraction = { messageId: string | null; itemId: string | null } & (
  | { kind: 'approval'; id: string; subject: BbNativeApprovalKind; detail: string | null;
    reason: string | null; note?: string; decisions: ReadonlyArray<BbNativeDecision> }
  | { kind: 'question'; id: string; questions: ReadonlyArray<BbNativeQuestion> });

/** An observed native decision, never a pending or actionable request. */
export interface BbResolvedApproval {
  part: Extract<BbNativeInteraction, { kind: 'approval' }> & {
    /** Sequence and wall time of the provider-confirmed resolution. */
    resolvedSeq?: number;
    resolvedAt?: number;
  };
  decision: BbNativeDecision;
}

export interface BbTokenCounts {
  input: number | null;
  output: number | null;
  cachedInput: number | null;
  cacheReadInput: number | null;
  cacheWriteInput: number | null;
  reasoningOutput: number | null;
}

export interface BbUsage {
  total: BbTokenCounts | null;
  last: BbTokenCounts | null;
  context: { usedTokens: number; windowTokens: number } | null;
  /** The chat was compacted and the agent has not reported its new size yet. */
  compacted?: true;
}

export interface BbSkill {
  skazSetting?: 'humanizer';
  id: string;
  name: string;
  description: string | null;
  scope: 'bb-builtin' | 'bb-project' | 'bb-user' | 'plugin' | 'provider-project' | 'provider-user'
    | 'shared-project' | 'shared-user';
  providers: ReadonlyArray<string>;
  enabled: boolean | null;
  command: string | null;
}

export type BbProductDecision = 'allow' | 'allow_chat' | 'deny';

export interface BbWikiCard {
  action: 'create' | 'edit' | 'rename' | 'delete';
  newTitle: string | null;
  linkingPages: number;
  changes: ReadonlyArray<{ op: 'add' | 'replace' | 'remove'; before: string | null; after: string | null;
    citationsBefore?: number; citationsAfter?: number }>;
  /** Changes omitted by an older server. */
  more: number;
}

export interface BbMcpFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  expiresAt: number;
  truncated?: boolean;
  unavailable?: boolean;
}

export interface BbMcpAction {
  ambiguous?: boolean;
  connectionId: string;
  name: string;
  operation: string;
  recipient: string;
  scope: 'once' | 'chat' | 'auto' | 'pending' | 'denied';
  failure?: string;
  files?: ReadonlyArray<BbMcpFile>;
}

export type BbMemoryScope = 'this_chat' | 'all_chats';

/** The plan of a test the agent wants to make. `knowledge`: some questions rest on its own knowledge. */
export type BbTestPlan = KbTestPlan & { title: string; knowledge: boolean };

/** What is added and how it is started. The agent wrote the settings; `fields` are for the user alone. */
export interface BbSetupCard {
  local: boolean;
  verified: boolean;
  failure?: string;
  name?: string;
  description?: string;
  /** What SKAZ's scan of the skill found. The user decides. */
  warning?: string;
  files?: number;
  leftOut?: number;
  /** The server is a package that will run on this computer. */
  package?: boolean;
  settings?: ReadonlyArray<{ name: string; value: string }>;
  /** Keys to type on the card. Their values travel with the decision and are never listed. */
  fields?: ReadonlyArray<string>;
}

export interface BbSearchRules {
  never: Array<string>;
  only: Array<string>;
  prefer: Array<string>;
  origin: 'settings' | 'chat';
  everywhere_once: boolean;
  only_empty: boolean;
}

interface ProductRecord {
  /** Set in the renderer for decisions from earlier segments of a chat. */
  originChatId?: string;
  requestId?: string;
  mcp?: BbMcpAction;
  memory?: {kind:'fact'|'instruction'; scope:BbMemoryScope|'choose'; retention:'until_deleted'};
  /** A skill or connection the agent asks to add. `detail` holds its address. */
  setup?: BbSetupCard;
  id: string;
  title: string;
  detail: string | null;
  effect: 'pending' | 'applied' | 'failed' | null;
  decisions: ReadonlyArray<BbProductDecision>;
  undoable: boolean;
  auto?: boolean;
  wikiFix?: { before: string; after: string; reason: string };
  wiki?: BbWikiCard;
  webSearch?: Pick<KbWebSearchPart, 'query' | 'engine' | 'searcher' | 'science' | 'browser'>
    & Partial<Pick<KbWebSearchPart, 'links' | 'call_id'>>
    & { requestedAt?: number; decidedAt?: number; rules?: BbSearchRules; hidden?: Array<{site: string; count: number}> };
}

export type BbProductInteraction = ProductRecord & (
  | { kind: 'web_search' | 'wiki_edit' | 'me_edit' | 'mcp_call' | 'mcp_connect' | 'skill_install'; status: 'pending' | 'allowed' | 'denied' | 'cancelled' | 'undone' }
  | { kind: 'question'; purpose?: 'study_consent' | 'study_plan'; plan?: BbTestPlan; status: 'pending' | 'answered' | 'cancelled';
      questions: ReadonlyArray<BbNativeQuestion>;
      late: boolean; answer: string | null });

export type BbProductAnswer = { op: 'product.answer'; chatId: string; interactionId: string } & (
  | { optionIndex: number; text?: never } | { text: string; optionIndex?: never });

export type BbAnswerResult = { kind: 'ok' } | { kind: 'message'; text: string; requestId?: string };

export interface BbProductPage {
  interactions: ReadonlyArray<BbProductInteraction>;
  cursor?: number;
  partial?: true;
}

export type BbCapabilityRequest =
  | { op: 'toolGrants.list'; chatId: string }
  | { op: 'toolGrants.clear'; chatId: string }
  | BbProductAnswer
  | { op: 'interactions.list'; chatId: string; afterSeq?: number }
  | { op: 'interactions.resolve'; chatId: string; interactionId: string; decision: BbNativeDecision }
  | { op: 'interactions.answer'; chatId: string; interactionId: string; answers: ReadonlyArray<BbNativeAnswer> }
  | { op: 'usage.get'; chatId: string }
  | { op: 'artifacts.save'; chatId: string }
  | { op: 'skills.list'; chatId: string }
  | { op: 'skills.get'; chatId: string; skillId: string }
  | { op: 'skills.setEnabled'; chatId: string; skillId: string; enabled: boolean }
  | { op: 'product.list'; chatId: string; since?: number }
  | { op: 'product.decide'; chatId: string; interactionId: string; decision: BbProductDecision; memoryScope?: BbMemoryScope;
    /** Only for a card with `setup.fields`. */
    values?: Readonly<Record<string, string>> }
  | { op: 'product.saveFile'; chatId: string; interactionId: string; fileId: string }
  | { op: 'product.undo'; chatId: string; interactionId: string };

export type BbCapabilityResponse =
  | { kind: 'toolGrantFailed' }
  | { kind: 'toolGrants'; nativeCount: number; productCount: number }
  | { kind: 'interactions'; interactions: ReadonlyArray<BbNativeInteraction>;
      resolved?: ReadonlyArray<BbResolvedApproval>; throughSeq?: number }
  | { kind: 'usage'; usage: BbUsage }
  | { kind: 'skills'; skills: ReadonlyArray<BbSkill> }
  | { kind: 'skill'; content: string }
  | ({ kind: 'product' } & BbProductPage)
  | BbAnswerResult;

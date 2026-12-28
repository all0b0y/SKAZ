import type {
  BbAnswerResult, BbCapabilityRequest, BbCapabilityResponse, BbNativeAnswer, BbNativeApprovalKind, BbProductAnswer,
  BbNativeDecision, BbNativeInteraction, BbNativeQuestion, BbProductDecision, BbProductInteraction, BbProductPage, BbResolvedApproval,
} from '../../frontend/src/api/bbCapabilities';
import { count, keys, record, text } from './capabilityValues';
import type { CapabilityObject, CapabilityValue } from './capabilityValues';
import { readBbSkill, readBbSkills, setBbSkillEnabled } from './skills';
import type { BbSkillPolicy, BbSkillSdk } from './skills';
import { readBbUsage } from './usage';
import type { PaperQuestion } from '../paperContract';

type NativeResolution =
  | { kind: 'request_answer'; value: { action: 'accept' | 'decline' } }
  | { decision: 'allow_once'; grantedPermissions: null }
  | { decision: 'deny' }
  | { kind: 'user_answer'; answers: Record<string, { selected: Array<string>; freeText?: string }> };

interface NativeTarget { threadId: string; interactionId: string }

export interface BbCapabilityBinding {
  archived?: boolean;
  threadId: string;
  projectId: string;
  providerId: string;
  environmentId: string | null;
}

export interface BbCapabilitySdk extends BbSkillSdk {
  threads: Parameters<typeof readBbUsage>[0] & {
    events: {
      list(input: { threadId: string; limit: number; order: 'asc'; types: ['system/interaction/lifecycle']; afterSeq?: number }): Promise<CapabilityValue>;
    };
    interactions: {
      list(input: { threadId: string }): Promise<CapabilityValue>;
      get(input: NativeTarget): Promise<CapabilityValue>;
      resolve(input: NativeTarget & { resolution: NativeResolution }): Promise<CapabilityValue>;
    };
  };
}

export interface BbProductCapabilities {
  answer(request: BbProductAnswer): Promise<BbAnswerResult>;
  list(chatId: string, since?: number): Promise<BbProductPage | ReadonlyArray<BbProductInteraction>>;
  decide(chatId: string, interactionId: string, decision: BbProductDecision,
    more?: { memoryScope?: 'this_chat' | 'all_chats'; values?: Readonly<Record<string, string>> }): Promise<void>;
  saveFile?(chatId: string, interactionId: string, fileId: string): Promise<void>;
  connectionName?(connectionId: string): Promise<string | null>;
  undo(chatId: string, interactionId: string): Promise<void>;
}

export interface BbCapabilitiesDependencies {
  getClient(): Promise<BbCapabilitySdk> | BbCapabilitySdk;
  assertSession(): void;
  resolveBinding(chatId: string): Promise<BbCapabilityBinding>;
  product: BbProductCapabilities;
  skills: BbSkillPolicy;
  toolGrants?(this: void, chatId: string, binding: BbCapabilityBinding, action: 'list' | 'clear' | 'grant',
    key?: string): Promise<{ keys: Array<string>; productCount: number }>;
  saveArtifact?(chatId: string, binding: BbCapabilityBinding): Promise<void>;
}

const identity = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);

const nativeDecision = (value: unknown): value is BbNativeDecision => value === 'allow_once' || value === 'deny';
const productDecision = (value: unknown): value is BbProductDecision =>
  value === 'allow' || value === 'allow_chat' || value === 'deny';

function validatedAnswers(value: unknown): Array<BbNativeAnswer> | null {
  if (!Array.isArray(value) || value.length > 10) {return null;}
  const answers: Array<BbNativeAnswer> = [];
  for (const candidate of value) {
    const answer = record(candidate);
    const questionId = text(answer?.questionId, 256);
    if (!answer || !questionId || !keys(answer, ['questionId', 'selected', 'freeText'])
      || !Array.isArray(answer.selected) || answer.selected.length > 4
      || !answer.selected.every((choice): choice is string => text(choice) !== null)
      || (answer.freeText !== undefined && text(answer.freeText) === null)) {return null;}
    const freeText = text(answer.freeText);
    const parsed: BbNativeAnswer = { questionId, selected: [...answer.selected] };
    if (freeText !== null) { parsed.freeText = freeText; }
    answers.push(parsed);
  }
  return new Set(answers.map(({ questionId }) => questionId)).size === answers.length ? answers : null;
}

/** Names of the keys a new connection asks for. */
export const setupField = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/u.test(value);

/** Keys typed on the card of a connection. A refusal never repeats what was typed. */
function typedValues(value: unknown): Record<string, string> | null {
  const typed = Object.entries(record(value) ?? {});
  if (!typed.length || typed.length > 8) {return null;}
  const values = typed.flatMap(([name, entered]): Array<[string, string]> => {
    const key = text(entered, 4000)?.trim();
    return setupField(name) && key ? [[name, key]] : [];
  });
  return values.length === typed.length ? Object.fromEntries(values) : null;
}

export function parseBbCapabilityRequest(candidate: unknown): BbCapabilityRequest {
  const input = record(candidate);
  const chatId = input?.chatId;
  const op = input?.op;
  const base = ['op', 'chatId'];
  if (input && identity(chatId)) {
    if (op === 'interactions.list' && keys(input, [...base, 'afterSeq'])) {
      if (input.afterSeq === undefined) { return { op, chatId }; }
      const afterSeq = count(input.afterSeq);
      if (afterSeq !== null) { return { op, chatId, afterSeq }; }
    }
    if (op === 'product.list' && keys(input, [...base, 'since'])) {
      if (input.since === undefined) {return { op, chatId };}
      const since = count(input.since);
      if (since !== null) {return { op, chatId, since };}
    }
    if (op === 'usage.get' || op === 'artifacts.save' || op === 'skills.list'
      || op === 'toolGrants.list' || op === 'toolGrants.clear') {
      if (keys(input, base)) {return { op, chatId };}
    }
    if (op === 'skills.get' || op === 'skills.setEnabled') {
      const skillId = text(input.skillId, 512);
      if (skillId && op === 'skills.get' && keys(input, [...base, 'skillId'])) {return { op, chatId, skillId };}
      if (skillId && op === 'skills.setEnabled' && typeof input.enabled === 'boolean'
        && keys(input, [...base, 'skillId', 'enabled'])) {return { op, chatId, skillId, enabled: input.enabled };}
    }
    if (identity(input.interactionId)) {
      const interactionId = input.interactionId;
      const target = [...base, 'interactionId'];
      if (op === 'product.answer') {
        const optionIndex = count(input.optionIndex);
        if (keys(input, [...target, 'optionIndex']) && optionIndex !== null && optionIndex < 4) {
          return { op, chatId, interactionId, optionIndex };
        }
        const reply = text(input.text, 10_000);
        if (keys(input, [...target, 'text']) && reply) { return { op, chatId, interactionId, text: reply }; }
      }
      if (op === 'product.saveFile' && keys(input, [...target, 'fileId']) && identity(input.fileId)
        && /^file-[a-f0-9]{12}$/u.test(input.fileId)) {return { op, chatId, interactionId, fileId: input.fileId };}
      if (op === 'product.decide' && input.decision === 'allow'
        && (input.memoryScope === 'this_chat' || input.memoryScope === 'all_chats')
        && keys(input, [...target, 'decision', 'memoryScope'])) {
        return { op, chatId, interactionId, decision: input.decision, memoryScope: input.memoryScope };
      }
      if (op === 'product.decide' && input.decision === 'allow' && keys(input, [...target, 'decision', 'values'])) {
        const values = typedValues(input.values);
        if (values) {return { op, chatId, interactionId, decision: input.decision, values };}
      }
      if (op === 'product.undo' && keys(input, target)) {return { op, chatId, interactionId };}
      if (op === 'interactions.resolve' && (nativeDecision(input.decision) || input.decision === 'allow_chat')
        && keys(input, [...target, 'decision'])) {
        return { op, chatId, interactionId, decision: input.decision };
      }
      if (op === 'product.decide' && productDecision(input.decision) && keys(input, [...target, 'decision'])) {
        return { op, chatId, interactionId, decision: input.decision };
      }
      if (op === 'interactions.answer' && keys(input, [...target, 'answers'])) {
        const answers = validatedAnswers(input.answers);
        if (answers) {return { op, chatId, interactionId, answers };}
      }
    }
  }
  throw new Error('Invalid agent capability request.');
}

export function question(value: unknown): BbNativeQuestion | null {
  const question = record(value);
  const id = text(question?.id, 256);
  const prompt = text(question?.prompt);
  if (!question || !id || !prompt || typeof question.multiSelect !== 'boolean'
    || typeof question.allowFreeText !== 'boolean' || (question.options !== undefined &&
      (!Array.isArray(question.options) || question.options.length > 10))) {return null;}
  const options = Array.isArray(question.options) ? question.options.flatMap((value) => {
    const option = record(value);
    const id = text(option?.value);
    const label = text(option?.label);
    const description = text(option?.description);
    if (!id || !label) { return []; }
    return [description === null ? { value: id, label } : { value: id, label, description }];
  }) : [];
  if ((Array.isArray(question.options) && options.length !== question.options.length)
    || new Set(options.map(option => option.value)).size !== options.length
    || (!question.allowFreeText && !options.length)) {return null;}
  return { id, prompt, options, multiSelect: question.multiSelect, required: question.required !== false,
    allowFreeText: question.allowFreeText };
}

function requestedAccess(subject: CapabilityObject): string | null {
  const permissions = record(subject.permissions);
  const files = record(permissions?.fileSystem);
  const lines: Array<string> = [];
  for (const key of ['read', 'write'] as const) {
    const paths = files?.[key];
    if (Array.isArray(paths)) {
      for (const path of paths) {
        if (text(path)) { lines.push(`${key === 'read' ? 'Read' : 'Write'} ${path}`); }
      }
    }
  }
  if (record(permissions?.network)?.enabled === true) { lines.push('Network access'); }
  return text(lines.join('\n'), 16_384);
}

function approvalDetail(subject: CapabilityObject, rawReason: unknown): {
  subject: BbNativeApprovalKind; detail: string | null; reason: string | null; note?: string;
} | null {
  const reason = text(rawReason);
  switch (subject.kind) {
    case 'command': return { subject: subject.kind, detail: text(subject.command, 16_384), note: text(subject.cwd) ?? undefined, reason };
    case 'file_change': return { subject: subject.kind, detail: text(subject.writeScope, 16_384), reason };
    case 'tool_use': {
      const presentation = record(subject.presentation);
      // A read can include private paths in the reason, title, detail or arguments.
      // Forward only the exact public skill manifest name. This never grants access.
      if (subject.tool === 'read') {
        return { subject: subject.kind, detail: 'read', reason: null,
          ...(presentation?.title === 'SKILL.md' && { note: 'SKILL.md' }) };
      }
      return { subject: subject.kind, detail: text(subject.tool), note: text(presentation?.detail) ?? undefined, reason };
    }
    case 'plan': return { subject: subject.kind, detail: text(subject.plan, 16_384), note: text(subject.planFilePath) ?? undefined, reason };
    case 'permission_grant': {
      const scopes = requestedAccess(subject);
      const tool = text(subject.toolName);
      return { subject: subject.kind, detail: scopes ?? tool, note: scopes && tool ? tool : undefined, reason };
    }
    default: return null;
  }
}

// Codex asks permission to invoke an MCP tool before SKAZ receives its arguments.
// A one-use reply here never grants network access or skips the SKAZ decision.
function codexTool(payload: CapabilityObject | null, providerId: string) {
  if (providerId !== 'codex' || payload?.kind !== 'provider-codex/mcp-elicitation') {return;}
  const data = record(payload.data);
  if (data?.kind !== 'tool_approval' || data.serverName !== 'skaz') {return;}
  const tool = text(data.toolName, 100);
  if (!tool || !/^skaz_[a-z0-9_]+$/u.test(tool)) {return;}
  const query = Array.isArray(data.params) && tool === 'skaz_web_search'
    ? data.params.map(record).find(field => field?.name === 'query') : undefined;
  const params = Array.isArray(data.params) ? data.params.map(record) : [];
  const param = (name: string, limit: number) => {
    const matches = params.filter(field => field?.name === name);
    const raw = matches.length === 1 ? text(matches[0]?.value, limit + 2) : null;
    if (!raw) { return null; }
    if (!raw.startsWith('"')) { return text(raw, limit); }
    try { return text(JSON.parse(raw), limit); } catch { return null; }
  };
  const id = param('connection_id', 128);
  const operation = param('tool', 256);
  return { tool, query: text(query?.value, 1024),
    connectionId: id && /^ext-[0-9a-f]{12}$/u.test(id) ? id : null,
    operation: operation && /^[A-Za-z0-9._:-]+$/u.test(operation) ? operation : null };
}

function pendingQuestions(payload: CapabilityObject, interactionId: string) {
  const rows = Array.isArray(payload.questions) && payload.questions.length ? payload.questions : [payload];
  const questions = rows.length <= 10 ? rows.map(question).filter((q): q is BbNativeQuestion => !!q) : [];
  if (questions.length === rows.length && new Set(questions.map(q => q.id)).size === rows.length) {
    return { questions };
  }
  // Keep the original prompt, never provider metadata or a partially parsed choice list.
  const prompts = rows.slice(0, 10).map(value => {
    const row = record(value);
    return text(row?.prompt, 16_384) ?? text(row?.question) ?? text(row?.text) ?? text(value);
  }).filter(Boolean);
  const prompt = prompts.join('\n') || text(payload.prompt) || text(payload.title) || 'Your answer';
  const row = rows.length === 1 ? record(rows[0]) : null;
  const id = text(row?.id, 256);
  const fallback: BbNativeQuestion = { id: id ?? interactionId, prompt, allowFreeText: true,
    options: [], multiSelect: false, required: true };
  // An interaction id can key the form, but can never replace a question id in the provider protocol.
  return { questions: [fallback], messageOnly: !id || row?.allowFreeText === false };
}

function normalizeNative(value: unknown, binding: BbCapabilityBinding): (BbNativeInteraction & { messageOnly?: boolean }) | null {
  const row = record(value);
  if (!row || !identity(row.id) || row.threadId !== binding.threadId || row.providerId !== binding.providerId
    || row.status !== 'pending') {return null;}
  const turnId = text(row.turnId, 256);
  const messageId = turnId ? `bb-turn:${turnId}` : null;
  const payload = record(row.payload);
  const elicitation = codexTool(payload, binding.providerId);
  if (elicitation) {
    return { kind: 'approval', id: row.id, subject: 'tool_use', detail: elicitation.tool,
      reason: elicitation.tool === 'skaz_web_search' ? 'Web search requires separate permission in SKAZ.'
        : elicitation.tool === 'skaz_mcp_call' ? 'The agent needs permission to request this action. SKAZ checks the destination and data separately.'
        : elicitation.tool === 'skaz_skill_install' || elicitation.tool === 'skaz_mcp_propose'
          ? 'Nothing is added yet. SKAZ will show the address and ask you separately.' : null,
      note: elicitation.query ?? undefined, decisions: ['allow_once', 'deny'], messageId, itemId: null };
  }
  if (payload?.kind === 'user_question') {
    return { id: row.id, kind: 'question', ...pendingQuestions(payload, row.id), messageId, itemId: null };
  }
  const subject = record(payload?.subject);
  const detail = subject && approvalDetail(subject, payload?.reason);
  if (payload?.kind !== 'approval' || !detail || !Array.isArray(payload.availableDecisions)) {return null;}
  const decisions = [...new Set(payload.availableDecisions.filter(nativeDecision))].filter(
    (decision) => decision === 'deny' || (detail.subject !== 'permission_grant' && detail.detail !== null),
  );
  return { kind: 'approval', id: row.id, ...detail, decisions,
    messageId, itemId: text(subject?.itemId, 256) };
}

/** BB's stored provider events omit availableDecisions. They supply a read-only
 * resolution, never the authority to resolve a request or to offer a button. */
function resolvedApproval(event: CapabilityObject, binding: BbCapabilityBinding): BbResolvedApproval | null {
  const row = record(record(event.data)?.interaction);
  const origin = record(row?.origin);
  const scope = record(event.scope);
  if (!row || !identity(row.id) || row.status !== 'resolved' || origin?.kind !== 'provider'
    || origin.providerId !== binding.providerId || (scope?.kind !== 'turn' && scope?.kind !== 'thread')) { return null; }
  const turnId = scope.kind === 'turn' ? text(scope.turnId, 256) : null;
  if (scope.kind === 'turn' && !turnId) { return null; }
  const resolution = record(row.resolution);
  const decision = resolution?.decision;
  const payload = record(row.payload);
  const elicitation = codexTool(payload, binding.providerId);
  const action = resolution?.kind === 'request_answer' ? record(resolution.value)?.action : null;
  if (elicitation && (action === 'accept' || action === 'decline')) {
    return { decision: action === 'accept' ? 'allow_once' : 'deny', part: {
      kind: 'approval', id: row.id, subject: 'tool_use', decisions: [], itemId: null,
      messageId: turnId ? `bb-turn:${turnId}` : null,
      detail: elicitation.operation ?? elicitation.tool, reason: 'Agent permission only',
    } };
  }
  const subject = record(payload?.subject);
  const detail = subject && approvalDetail(subject, payload?.reason);
  if (payload?.kind !== 'approval' || !detail || !nativeDecision(decision)) { return null; }
  return { decision, part: { kind: 'approval', id: row.id, ...detail, decisions: [],
    messageId: turnId ? `bb-turn:${turnId}` : null, itemId: text(subject?.itemId, 256) } };
}

// Only project display labels from confirmed turns. A free-text reply can be
// followed by a normal chat message, never another resolve on the closed request.
function questionHistory(event: CapabilityObject, binding: BbCapabilityBinding): Array<PaperQuestion> {
  const row = record(record(event.data)?.interaction);
  const payload = record(row?.payload);
  const origin = record(row?.origin);
  const scope = record(event.scope);
  const turn = scope?.kind === 'turn' && text(scope.turnId, 256);
  if (!row || !identity(row.id) || !turn || origin?.kind !== 'provider' || origin.providerId !== binding.providerId
    || (row.status !== 'resolved' && row.status !== 'interrupted') || payload?.kind !== 'user_question'
    || !Array.isArray(payload.questions) || payload.questions.length > 10) { return []; }
  const resolution = record(row.resolution);
  const answers = resolution?.kind === 'user_answer' ? record(resolution.answers) : null;
  const cancelled = row.status === 'interrupted';
  if (!cancelled && !answers) { return []; }
  const result: Array<PaperQuestion> = [];
  for (const candidate of payload.questions) {
    const q = question(candidate);
    if (!q) { continue; }
    const reply = answers && Object.hasOwn(answers, q.id) ? record(answers[q.id]) : null;
    const selected = reply?.selected;
    const free = q.allowFreeText && !!text(reply?.freeText);
    let answer: string | null = null;
    if (!cancelled) {
      if (!Array.isArray(selected) || selected.length > (q.multiSelect ? 4 : 1)
        || new Set(selected).size !== selected.length || (!selected.length && !free)) { continue; }
      const labels = selected.map(value => q.options.find(o => o.value === value)?.label);
      if (labels.some(label => !label)) { continue; }
      answer = labels.join(', ') || null;
    }
    result.push({
      type: 'question', id: row.id + ':' + q.id, messageId: 'bb-turn:' + turn, question: q.prompt,
      options: !cancelled && !answer && !q.multiSelect
        ? q.options.map(o => ({ label: o.label, description: o.description ?? '', recommended: false })) : [],
      allow_other: q.allowFreeText, answer, status: cancelled ? 'cancelled' : answer ? 'answered' : 'superseded',
    });
  }
  return result;
}

/** interactions.list returns only pending/resolving rows. The server appends
 * system/interaction/lifecycle atomically when the provider confirms a decision.
 * Fetch only that event type and resume after the last observed sequence. */
async function approvalHistory(sdk: BbCapabilitySdk, binding: BbCapabilityBinding, afterSeq = 0) {
  const resolved = new Map<string, BbResolvedApproval>();
  const questions = new Map<string, PaperQuestion>();
  let throughSeq = afterSeq;
  for (;;) {
    const start = throughSeq;
    const events = await sdk.threads.events.list({
      threadId: binding.threadId, types: ['system/interaction/lifecycle'], order: 'asc', limit: 100,
      ...(start > 0 && { afterSeq: start }),
    });
    if (!Array.isArray(events)) { break; }
    for (const value of events) {
      const event = record(value);
      const seq = count(event?.seq);
      if (event?.threadId !== binding.threadId || event.type !== 'system/interaction/lifecycle' || seq === null || seq <= start) { continue; }
      throughSeq = Math.max(throughSeq, seq);
      const approval = resolvedApproval(event, binding);
      if (approval) {
        approval.part.resolvedSeq = seq;
        const at = count(event.createdAt);
        if (at !== null && at <= 8.64e15) { approval.part.resolvedAt = at; }
        resolved.set(approval.part.id, approval);
      }
      else { for (const item of questionHistory(event, binding)) { questions.set(item.id, item); } }
    }
    if (events.length < 100 || throughSeq === start) { break; }
  }
  return { resolved: [...resolved.values()].reverse(), throughSeq,
    ...(questions.size && { questions: [...questions.values()] }) };
}

function resolveAnswers(questions: ReadonlyArray<BbNativeQuestion>, supplied: ReadonlyArray<BbNativeAnswer>): NativeResolution {
  for (const answer of supplied) {
    const q = questions.find((item) => item.id === answer.questionId);
    if (!q || (!q.multiSelect && answer.selected.length > 1) || (!q.allowFreeText && answer.freeText !== undefined)
      || new Set(answer.selected).size !== answer.selected.length
      || answer.selected.some((value) => !q.options.some((option) => option.value === value))) {
      throw new Error('This answer is unavailable.');
    }
  }
  for (const q of questions.filter(({ required }) => required)) {
    const answer = supplied.find(({ questionId }) => questionId === q.id);
    if (!answer || (!answer.selected.length && !answer.freeText?.trim())) {throw new Error('Answer every required question.');}
  }
  return { kind: 'user_answer', answers: Object.fromEntries(supplied.map(({ questionId, selected, freeText }) => [
    questionId, freeText === undefined ? { selected: [...selected] } : { selected: [...selected], freeText },
  ])) };
}

// The renderer cannot name a scope. In particular a generic read of "SKILL.md"
// does not identify a path, and cannot authorize future reads of other files.
function grantKey(raw: unknown, binding: BbCapabilityBinding): string | null {
  const fields = codexTool(record(record(raw)?.payload), binding.providerId);
  switch (fields?.tool) {
    case 'skaz_web_search': return 'web_search';
    case 'skaz_web_read': return 'web_read';
    case 'skaz_calculate': return 'calculate';
    case 'skaz_mcp_call': return fields.connectionId && fields.operation
      ? 'mcp:' + fields.connectionId + ':' + fields.operation : null;
    default: return null;
  }
}

// Main can receive overlapping polls from multiple windows. Revalidate in
// order with revocations. This cache holds no authority to use a tool.
class ToolDecisions {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly shown = new Map<string, string | null>();
  async run<T>(chatId: string, work: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(chatId) ?? Promise.resolve()).then(work);
    const done = result.then(() => {}, () => {});
    this.queues.set(chatId, done);
    try { return await result; }
    finally { if (this.queues.get(chatId) === done) { this.queues.delete(chatId); } }
  }
  remember(id: string, value: string | null) {
    this.shown.set(id, value);
    if (this.shown.size > 512) {
      const oldest = this.shown.keys().next().value;
      if (oldest) { this.shown.delete(oldest); }
    }
  }
  previous(id: string) { return this.shown.get(id); }
}
const decisionsByClient = new WeakMap<BbCapabilitySdk, ToolDecisions>();
function decisionsFor(sdk: BbCapabilitySdk) {
  let state = decisionsByClient.get(sdk);
  if (!state) { state = new ToolDecisions(); decisionsByClient.set(sdk, state); }
  return state;
}

function pendingScope(chatId: string, binding: BbCapabilityBinding, interactionId: string) {
  return [chatId, binding.threadId, binding.providerId, interactionId].join('/');
}

async function applyToolGrant(deps: BbCapabilitiesDependencies, sdk: BbCapabilitySdk, chatId: string,
  binding: BbCapabilityBinding, key: string, item: Extract<BbNativeInteraction, {kind: 'approval'}>,
  listed: () => ReturnType<NonNullable<BbCapabilitiesDependencies['toolGrants']>>,
): Promise<BbNativeInteraction | null> {
  const grants = deps.toolGrants;
  if (!grants || binding.archived || !item.decisions.includes('allow_once')) { return item; }
  const state = decisionsFor(sdk);
  const scope = pendingScope(chatId, binding, item.id);
  return state.run(chatId, async () => {
    if (state.previous(scope) === null) { return null; }
    try {
      const saved = await listed();
      deps.assertSession();
      if (!saved.keys.includes(key)) {
        state.remember(scope, key);
        return { ...item, decisions: ['allow_once', 'allow_chat', 'deny'] as const };
      }
      const target = {threadId: binding.threadId, interactionId: item.id};
      const current = await sdk.threads.interactions.get(target);
      const checked = normalizeNative(current, binding);
      if (checked?.kind !== 'approval' || checked.id !== item.id || !checked.decisions.includes('allow_once')
        || grantKey(current, binding) !== key) { return item; }
      deps.assertSession();
      const confirmed = await grants(chatId, binding, 'list');
      deps.assertSession();
      if (!confirmed.keys.includes(key)) {
        state.remember(scope, key);
        return { ...item, decisions: ['allow_once', 'allow_chat', 'deny'] as const };
      }
      await sdk.threads.interactions.resolve({ ...target, resolution: {kind:'request_answer', value:{action:'accept'}} });
      state.remember(scope, null);
      return null;
    } catch {
      deps.assertSession();
      // A disconnected permission store must leave one-time decisions usable.
      return item;
    }
  });
}

export function createBbCapabilities(deps: BbCapabilitiesDependencies) {
  return async (candidate: unknown): Promise<BbCapabilityResponse> => {
    const input = parseBbCapabilityRequest(candidate);
    const binding = await deps.resolveBinding(input.chatId);
    if (input.op === 'product.answer') {return deps.product.answer(input);}
    if (input.op === 'product.list') {
      const page = await deps.product.list(input.chatId, input.since);
      return { kind: 'product', ...('interactions' in page ? page : { interactions: page }) };
    }
    if (input.op === 'product.decide') {
      const { memoryScope, values } = input;
      if (memoryScope || values) {
        await deps.product.decide(input.chatId, input.interactionId, input.decision,
          { ...(memoryScope && { memoryScope }), ...(values && { values }) });
      } else {
        await deps.product.decide(input.chatId, input.interactionId, input.decision);
      }
      return { kind: 'ok' };
    }
    if (input.op === 'product.saveFile') {
      if (!deps.product.saveFile) { throw new Error('The original file is unavailable.'); }
      await deps.product.saveFile(input.chatId, input.interactionId, input.fileId);
      return { kind: 'ok' };
    }
    if (input.op === 'product.undo') {
      await deps.product.undo(input.chatId, input.interactionId);
      return { kind: 'ok' };
    }
    if (input.op === 'artifacts.save') {
      if (!deps.saveArtifact) { throw new Error('Workspace files are unavailable.'); }
      await deps.saveArtifact(input.chatId, binding);
      return { kind: 'ok' };
    }
    const sdk = await deps.getClient();
    const { threadId } = binding;
    switch (input.op) {
      case 'toolGrants.list':
      case 'toolGrants.clear': {
        const grants = deps.toolGrants;
        if (!grants || binding.archived) { throw new Error('Tool permissions are unavailable.'); }
        return decisionsFor(sdk).run(input.chatId, async () => {
          const clear = input.op === 'toolGrants.clear';
          const result = await grants(input.chatId, binding, clear ? 'clear' : 'list');
          return clear ? {kind:'ok'} as const :
            { kind:'toolGrants', nativeCount: result.keys.length, productCount:result.productCount } as const;
        });
      }
      case 'usage.get': return { kind: 'usage', usage: await readBbUsage(sdk.threads, threadId) };
      case 'skills.list': return { kind: 'skills', skills: await readBbSkills(sdk, binding, deps.skills) };
      case 'skills.get': return { kind: 'skill', content: await readBbSkill(sdk, binding, input.skillId) };
      case 'skills.setEnabled':
        await setBbSkillEnabled(sdk, binding, deps.skills, input.skillId, input.enabled);
        return { kind: 'ok' };
      case 'interactions.list': {
        const [rows, history] = await Promise.all([
          binding.archived ? [] : sdk.threads.interactions.list({ threadId }),
          // History is optional. Keep pending actions available and retry on the next poll.
          approvalHistory(sdk, binding, input.afterSeq).catch(() => undefined),
        ]);
        if (!Array.isArray(rows)) {throw new Error('Invalid agent interactions.');}
        const names = new Map<string, Promise<string | null>>();
        let permissions: ReturnType<NonNullable<typeof deps.toolGrants>> | undefined;
        const listed = () => {
          if (!deps.toolGrants) {throw new Error('Tool permissions are unavailable.');}
          return permissions ??= deps.toolGrants(input.chatId, binding, 'list');
        };
        const interactions = await Promise.all(rows.map(async (row) => {
          let item = normalizeNative(row, binding);
          const key = grantKey(row, binding);
          if (key && item?.kind === 'approval') {
            item = await applyToolGrant(deps, sdk, input.chatId, binding, key, item, listed);
          }
          if (item?.kind !== 'approval' || item.detail !== 'skaz_mcp_call') {return item;}
          const fields = codexTool(record(record(row)?.payload), binding.providerId);
          const id = fields?.connectionId;
          if (id && deps.product.connectionName && !names.has(id)) {
            names.set(id, deps.product.connectionName(id).catch(() => null));
          }
          const name = id ? await names.get(id) : null;
          const app = name ?? id ?? 'Connected app';
          return { ...item, detail: app + ' · ' + (fields?.operation ?? 'Request an action'),
            note: 'This step only lets the agent ask SKAZ. A matching chat permission may already exist.' };
        }));
        return { kind: 'interactions', interactions: interactions.flatMap(item => item ?? []), ...history };
      }
      default: {
        const target = { threadId, interactionId: input.interactionId };
        if (input.op === 'interactions.resolve' && input.decision === 'allow_chat') {
          const grants = deps.toolGrants;
          if (!grants || binding.archived) { throw new Error('This decision is unavailable.'); }
          const state = decisionsFor(sdk);
          return state.run(input.chatId, async () => {
            const scope = pendingScope(input.chatId, binding, input.interactionId);
            const pending = await sdk.threads.interactions.get(target);
            const current = normalizeNative(pending, binding);
            const key = grantKey(pending, binding);
            if (!key || state.previous(scope) !== key || current?.kind !== 'approval'
              || current.id !== input.interactionId || !current.decisions.includes('allow_once')) {
              throw new Error('The requested tool has changed.');
            }
            deps.assertSession();
            await sdk.threads.interactions.resolve({...target, resolution:{kind:'request_answer', value:{action:'accept'}}});
            state.remember(scope, null);
            deps.assertSession();
            try { await grants(input.chatId, binding, 'grant', key); }
            catch {
              deps.assertSession();
              return {kind:'toolGrantFailed'} as const;
            }
            return {kind:'ok'} as const;
          });
        }
        const raw = await sdk.threads.interactions.get(target);
        // The pending record may have arrived after the user closed its library.
        // Validate the owner immediately before either native write.
        deps.assertSession();
        const row = record(raw);
        const interrupted = input.op === 'interactions.answer' && row?.status === 'interrupted';
        const current = normalizeNative(interrupted ? { ...row, status: 'pending' } : raw, binding);
        if (!current || current.id !== input.interactionId) {throw new Error('This interaction is no longer available.');}
        let resolution: NativeResolution;
        if (input.op === 'interactions.answer') {
          if (current.kind !== 'question') {throw new Error('This interaction is not a question.');}
          resolution = resolveAnswers(current.questions, input.answers);
          if (!current.messageOnly && !interrupted) {
            try {
              await sdk.threads.interactions.resolve({ ...target, resolution });
              return { kind: 'ok' };
            } catch (error) {
              // A declined or expired question can still receive an ordinary message.
              // Never duplicate an uncertain network response.
              const status = record(error)?.status;
              if (status !== 400 && status !== 404 && status !== 409) {throw error;}
              deps.assertSession();
              if (status === 409) {
                // A concurrent answer may have won. Only retry an expired question as a message.
                const latest = record(await sdk.threads.interactions.get(target));
                deps.assertSession();
                if (latest?.status !== 'interrupted' || latest.id !== current.id || latest.threadId !== threadId
                  || latest.providerId !== binding.providerId) {throw error;}
              }
            }
          }
          const latest = await deps.resolveBinding(input.chatId);
          if (latest.threadId !== threadId || latest.providerId !== binding.providerId || latest.projectId !== binding.projectId) {
            throw new Error('The active chat changed.');
          }
          const lines = input.answers.map(answer => {
            const q = current.questions.find(item => item.id === answer.questionId);
            const labels = answer.selected.map(value => q?.options.find(item => item.value === value)?.label);
            return [...labels, answer.freeText].filter(Boolean).join(', ');
          });
          const reply = text(lines.join('\n'), 10_000);
          if (!reply) {throw new Error('A reply is required.');}
          return { kind: 'message', text: 'Answer to the question: ' + reply };
        } else {
          if (current.kind !== 'approval' || !current.decisions.includes(input.decision)) {throw new Error('This decision is unavailable.');}
          resolution = codexTool(record(record(raw)?.payload), binding.providerId)
            ? { kind: 'request_answer', value: { action: input.decision === 'deny' ? 'decline' : 'accept' } }
            : input.decision === 'deny' ? { decision: 'deny' } : { decision: 'allow_once', grantedPermissions: null };
        }
        await sdk.threads.interactions.resolve({ ...target, resolution });
        return { kind: 'ok' };
      }
    }
  };
}

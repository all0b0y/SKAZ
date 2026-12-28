import { createHash } from 'node:crypto';
import { BB_HISTORY_RANGE } from '../../frontend/src/api/bbChat';
import type { BbChatMessage, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { BbChatBinding, BbChatBindings } from './chatBindings';

type Snapshot = Extract<BbChatResponse, { kind: 'snapshot' }>;
const MAX_CONTEXT_CHARS = 12_000;
const MAX_CONTEXT_ROWS = 12;

// Only explicit provider transitions share a conversation. Older records
// with a parent link alone never grant access to that parent's transcript.
export async function conversationChain(leaf: BbChatBinding, find: BbChatBindings['find']) {
  const rows = [leaf];
  const visited = new Set([leaf.chat_id]);
  let current = leaf;
  while (current.continuation) {
    const parentId = current.parent_chat_id;
    if (!parentId || visited.has(parentId) || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:@-]{0,191}$/u.test(parentId)) {
      throw new Error('Invalid conversation link.');
    }
    const parent = await find(parentId);
    if (!parent || parent.chat_id !== parentId || parent.library_id !== leaf.library_id || parent.host_id !== leaf.host_id
      || parent.project_id !== leaf.project_id || (parent.archived_at_ms === null) !== (leaf.archived_at_ms === null)
      || (current.expected_parent_scope_revision && parent.scope_revision !== current.expected_parent_scope_revision)
      || JSON.stringify(parent.scope) !== JSON.stringify(leaf.scope)) {
      throw new Error('Conversation scope changed.');
    }
    rows.unshift(parent);
    visited.add(parentId);
    current = parent;
  }
  return rows;
}

export function historicalId(chatId: string, messageId: string) {
  return 'bb-history:' + createHash('sha256').update(JSON.stringify([chatId, messageId])).digest('hex');
}

// Native event sequences start over in each thread. Move only older pages into
// separate ranges, preserving the active thread's cursor and native turn ids.
export function historicalMessages(messages: Array<BbChatMessage>, origin: string, distance: number) {
  const shift = distance * BB_HISTORY_RANGE;
  for (const message of messages) {
    if (message.seq >= BB_HISTORY_RANGE || !Number.isSafeInteger(message.seq - shift)) {
      throw new Error('Conversation sequence outside the supported range.');
    }
    message.bbOriginChatId = origin;
    message.bbNativeId = message.id;
    message.id = historicalId(origin, message.id);
    if (message.bbReplyTo) { message.bbReplyTo = historicalId(origin, message.bbReplyTo); }
    if (message.input?.quotes.length) {
      message.input = { ...message.input, quotes: message.input.quotes.map(quote =>
        quote.source === 'chat' && quote.id === origin && quote.message_id
          ? { ...quote, message_id: historicalId(origin, quote.message_id) } : quote) };
    }
    message.seq -= shift;
    for (const fragment of message.bbAssistant?.fragments ?? []) {
      fragment.sourceSeqStart -= shift;
      fragment.sourceSeqEnd -= shift;
    }
  }
  return messages;
}

// Do not transfer credential-bearing lines or private dispatch envelopes,
// even if a provider printed them into a visible reply.
const ENVELOPE = /<\/?skaz_me_turn\b|SKAZ transport receipt|BEGIN [A-Z ]*PRIVATE KEY/iu;
const CREDENTIAL = /\b(?:authorization|proxy-authorization|cookie|set-cookie|password|api[_ -]?key|access[_ -]?token)\s*[:=]|\b(?:bearer\s+|sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-|bbl_)[\w.\-+/=]{12,}/iu;

function visibleText(message: BbChatMessage): string {
  const fragments = message.bbAssistant?.fragments ?? [];
  return message.parts.flatMap((part, index) => {
    if (part.type !== 'text' || fragments.some(f => f.phase === 'commentary' && f.partStart <= index && index < f.partEnd)) { return []; }
    return [part.text];
  }).join('\n').trim();
}

/** For another agent: a message with anything like a credential does not go at all. */
export function shareableMessageText(message: BbChatMessage) {
  const text = visibleText(message);
  return ENVELOPE.test(text) || CREDENTIAL.test(text) ? '' : text;
}

/** For SKAZ's own copy of the chats: only the lines go that look like a credential. An answer about code often has one. */
export function keptMessageText(message: BbChatMessage) {
  const text = visibleText(message);
  return ENVELOPE.test(text) ? '' : text.split('\n').map(line => CREDENTIAL.test(line) ? '…' : line).join('\n');
}

function questionFiles(message: BbChatMessage) {
  if (message.role !== 'user' || message.bbInputUnavailable || !Array.isArray(message.bbFiles)) {return [];}
  return message.bbFiles.flatMap(file => {
    if (typeof file?.id !== 'string' || !/^file-[0-9a-f]{32}$/u.test(file.id) || typeof file.name !== 'string') {return [];}
    const name = file.name.replaceAll(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, '').replaceAll(/\s+/gu,' ').trim();
    const safe = name && !ENVELOPE.test(name) && !CREDENTIAL.test(name) && !CREDENTIAL.test(name.replaceAll('_',' ')) &&
      !/(?:^|[^\p{L}\d])(?:secret|token|password|api[-_ ]?key)\s*[:=]/iu.test(name);
    return [{ id:file.id, name:safe ? name : '…' }];
  });
}

/** The prompt and the tool grant use the same explicit selection. The picker can
 * display eligible filenames locally even when none will go to the next provider. */
export function continuationPreview(binding: BbChatBinding, page: Snapshot, sharedFiles: Array<string> = [],
  approvedVersion?: string | null) {
  const current = buildPreview(binding, page, sharedFiles, 'selection');
  if (!approvedVersion || sharedFiles.length || current.version === approvedVersion) {return current;}
  // A migrated chat may still be waiting for its first turn. Reproduce the
  // exact historic digest, but transfer only text within the approved window.
  for (const mode of ['legacy-files', 'legacy-text'] as const) {
    const previous = buildPreview(binding, page, [], mode);
    if (previous.version === approvedVersion) {return previous;}
  }
  return current;
}

function clipped(line:string, remaining:number) {
  return line.length <= remaining ? line : line.slice(0, remaining - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
}

function buildPreview(binding: BbChatBinding, page: Snapshot, sharedFiles: Array<string>,
  mode: 'selection' | 'legacy-files' | 'legacy-text') {
  const inherited = new Set(binding.shared_files);
  const candidates = new Map<string, {id:string; name:string}>();
  const rows = [];
  for (const message of [...page.chat.messages].reverse()) {
    if (message.role === 'system' || message.state !== 'done' || message.bbAssistant?.beforePartial) { continue; }
    const words = shareableMessageText(message);
    if (!words && visibleText(message)) {continue;}
    const files = mode === 'legacy-text' ? [] : questionFiles(message).filter(file =>
      mode === 'legacy-files' || !message.bbOriginChatId || inherited.has(file.id));
    if (!words && !files.length) {continue;}
    rows.push({message,words,files});
    for (const file of files) {
      if (candidates.size < 50) {candidates.set(file.id, file);}
    }
    if (rows.length === MAX_CONTEXT_ROWS) {break;}
  }
  const chosen = new Set(sharedFiles);
  const includedFiles = new Set<string>();
  const lines: Array<string> = [];
  const reviewed: Array<string> = [];
  const included: Array<string> = [];
  let remaining = MAX_CONTEXT_CHARS;
  for (const {message,words,files} of rows) {
    const attachments = mode === 'legacy-files' ? files : files.filter(file => chosen.has(file.id) && candidates.has(file.id));
    const body = [words, ...attachments.map(file => 'File ' + file.id + ' · ' + file.name)].filter(Boolean).join('\n');
    if (!body) {continue;}
    const prefix = message.role === 'user' ? 'User: ' : 'Assistant: ';
    const line = prefix + body;
    if (line.length > remaining && reviewed.length) { break; }
    const approved = clipped(line,remaining);
    reviewed.unshift(approved);
    if (mode === 'legacy-files') {
      if (words) {lines.unshift(prefix.length + words.length >= remaining ? approved : prefix + words);}
    } else {
      if (line.length <= remaining) {for (const file of attachments) {includedFiles.add(file.id);}}
      lines.unshift(approved);
    }
    included.unshift(message.id);
    remaining -= line.length + 2;
    if (remaining < 20) {break;}
  }
  const text = lines.join('\n\n');
  const version = createHash('sha256').update(JSON.stringify([
    binding.library_id, binding.chat_id, binding.thread_id, binding.scope_revision, included, reviewed.join('\n\n'),
    ...(sharedFiles.length ? [sharedFiles] : []),
  ])).digest('hex');
  return { kind: 'continuation' as const, text, version, files: mode === 'selection' ? [...candidates.values()] : [],
    selectionComplete: includedFiles.size === sharedFiles.length };
}

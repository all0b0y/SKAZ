import type { BbChatCursor, BbChatMessage, BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { KbChatExport, KbMessage, KbQuote, KbSavedAnalysis } from '../../frontend/src/api/kb/types.gen';
import { mergeBbChatMessages } from '../../frontend/src/kb/api/bbChatClient';
import { finalMessage } from '../../frontend/src/api/bbPresentation';
import { canvasTurnId } from '../../frontend/src/api/bbCanvas';
import { asTurns } from '../../frontend/src/api/bbTurns';
import { planQuestion } from '../../frontend/src/api/bbPlan';
import { BbBackendError } from './backend';
import type { BbBackend } from './backend';
import type { BbSession } from './bootstrap';
import type { BbChatBinding, BbChatTuple } from './chatBindings';
import { presentationId } from './chatTimeline';
import { historicalId } from './chatContinuation';

type ContentRequest = Extract<BbChatRequest, { op: 'saveAnswer' | 'saveChat' | 'export' }>;
export interface ContentRead { binding: BbChatBinding; exporting: boolean }
export type ContentDispatch = (request: BbChatRequest, read?: ContentRead) => Promise<BbChatResponse>;
interface Projection {
  message_id: string; role: 'user' | 'assistant'; text: string; created_at: string; reply_to?: string;
  quotes?: Array<KbQuote>; files?: Array<string>; state?: Exclude<BbChatMessage['state'], 'streaming'>;
}
interface VerifiedExport extends KbChatExport { scope_revision: string }
export type BbExportProjection = BbChatTuple & { file_name: string; markdown: string; scope_revision: string };
export interface BbContentRuntime {
  getSession(): Pick<BbSession, 'libraryId' | 'projectId' | 'hostId'> | undefined;
}

const failure = (message: string): BbChatResponse => ({ kind: 'error', code: 'BB_CONTENT_UNAVAILABLE', message });

function exportPart(part: KbMessage['parts'][number]) {
  if (part.type === 'text') { return part.text; }
  if (part.type === 'answer_block') { return part.markdown ?? ''; }
  if (part.type === 'cite') { return `⟦m:${part.citation.material_id}:${part.citation.seg}⟧`; }
  if (part.type === 'page' && part.available!==false && part.block_id) {return `⟦p:${part.page.id}#${part.block_id}⟧`;}
  if (part.type === 'web_cite') { return `⟦w:${part.id}⟧`; }
  return '';
}

function project(message: BbChatMessage, exporting: boolean): Projection | undefined {
  if (message.role !== 'user' && message.role !== 'assistant') {return;}
  if (message.role === 'assistant' && (message.bbAssistant?.withheld || message.state === 'streaming' ||
    (!exporting && message.state !== 'done'))) {return;}
  const starts = new Set(message.bbAssistant?.fragments.map((fragment) => fragment.partStart));
  // Two messages of one turn are two paragraphs, as on the screen.
  let text = message.parts.reduce((all, part, index) => {
    const next = exportPart(part);
    return next && all && starts.has(index) ? all.trimEnd() + '\n\n' + next : all + next;
  }, '');
  if (message.role === 'user') {
    const count = message.input?.attachments.length ?? message.bbFiles?.length ?? 0;
    if (message.bbInputUnavailable) {text = '[Message details unavailable]';}
    else if (message.input?.text.trim()) {text = message.input.text;}
    else if (count) {text = '[' + count + (count === 1 ? ' attachment]' : ' attachments]');}
    if (!message.bbPlanNote) {text = planQuestion(text).text;}
  }
  const line: Projection = { message_id: message.id, role: message.role, text, created_at: message.created_at };
  if (exporting && message.role === 'user' && !message.bbInputUnavailable) {
    if (message.input?.quotes.length) {line.quotes = message.input.quotes;}
    if (message.bbFiles?.length) {line.files = message.bbFiles.map(file => file.name);}
  }
  if (exporting && message.role === 'assistant' && message.state !== 'streaming') {line.state = message.state;}
  if (!text.trim() && !line.quotes?.length && !line.files?.length && (!line.state || line.state === 'done')) {return;}
  return line;
}

/** Obtain the selected text from the bound SDK timeline. The renderer chooses IDs only. */
export async function bbChatContent(
  request: ContentRequest, dispatch: ContentDispatch, backend: BbBackend, bootstrap: BbContentRuntime,
  receiveExport?: (projection: BbExportProjection) => void, binding?: BbChatBinding,
): Promise<BbChatResponse> {
  const session = bootstrap.getSession();
  if (!session) { return failure('The chat engine is still starting.'); }
  try {
    const row = binding ?? await backend.request<BbChatBinding>('GET', `/kb/internal/bb/bindings/${request.chatId}`);
    if (row.library_id !== session.libraryId || row.project_id !== session.projectId || row.host_id !== session.hostId
      || row.chat_id !== request.chatId) { return failure('This conversation belongs to another library.'); }
    const pages: Array<Array<KbMessage>> = [];
    const cursors = new Set<string>();
    let bytes = 0;
    let received = 0;
    let before: BbChatCursor | undefined;
    do {
      if (bootstrap.getSession() !== session) { return failure('The active library changed.'); }
      const page = await dispatch({ op: 'snapshot', chatId: request.chatId, before }, {binding:row, exporting:request.op === 'export'});
      if (page.kind === 'error') { return page; }
      if (page.kind !== 'snapshot' || page.chat.id !== request.chatId) { return failure('Couldn’t confirm this conversation.'); }
      pages.push(page.chat.messages);
      received += page.chat.messages.length;
      for (const message of page.chat.messages) {
        bytes += message.parts.reduce((sum, part) => sum + (part.type === 'text' ? Buffer.byteLength(part.text) : 0), 0);
      }
      if (received > 10_000 || pages.length > 500 || bytes > 8 * 1024 * 1024) { return failure('This conversation exceeds the export size limit.'); }
      before = page.older ?? undefined;
      if (before) {
        const key = JSON.stringify(before);
        if (cursors.has(key)) { return failure('The conversation history changed. Try again.'); }
        cursors.add(key);
      }
    } while (before);
    let rows: ReturnType<typeof mergeBbChatMessages> = [];
    for (const page of pages.reverse()) { rows = mergeBbChatMessages(rows, page); }
    const messages: Array<Projection> = [];
    const aliases = new Map<string, Array<string>>();
    const canvasTurns: Array<{chatId: string; turnId: string}> = [];
    for (const turn of asTurns(rows)) {
      const question = turn.question && project(turn.question, request.op === 'export');
      if (question) {messages.push(question);}
      for (const entry of turn.answers) {
        const message = finalMessage(entry);
        const line = project(message, request.op === 'export');
        if (!line) {continue;}
        if (message.bbAssistant?.beforePartial) { return failure('Couldn’t verify the full answer. Open the chat and try again.'); }
        if (question) {line.reply_to = question.message_id;}
        const origin = message.bbOriginChatId;
        if (message.bbAssistant) {
          const ids = message.bbAssistant.fragments.map(({id}) => origin ? historicalId(origin, id) : id);
          aliases.set(line.message_id, [...new Set(ids)]);
        }
        if (message.parts.some(part => part.type === 'answer_block' ?
          part.kind === 'canvas' || part.block?.kind === 'canvas' : part.type === 'text' && /(?:`{3,}|~{3,})\s*skaz-canvas\b/iu.test(part.text))) {
          canvasTurns.push({chatId: origin ?? request.chatId, turnId: canvasTurnId(message)});
        }
        messages.push(line);
      }
    }
    if (!messages.length || bootstrap.getSession() !== session) { return failure('No completed conversation is available.'); }
    let answer: Projection | undefined;
    if (request.op === 'saveAnswer') {
      answer = messages.find(line => line.role === 'assistant' && line.message_id === request.messageId);
      if (!answer) {
        const matches = messages.filter(line => aliases.get(line.message_id)?.includes(request.messageId));
        if (matches.length === 1) {answer = matches[0];}
      }
      if (!answer) {return failure('This answer is unavailable or still being written.');}
    }
    const projected = answer ? messages.filter((line) => line === answer || line.message_id === answer.reply_to) : messages;
    if (projected.length > 1000 || projected.some((line) => line.text.length > 200_000)
      || projected.reduce((total, line) => total + line.text.length, 0) > 2_000_000) {
      return failure('This conversation exceeds the export size limit.');
    }
    // Use the same backend ids as the live answer projection. Match the
    // renderer selection against the original, verified SDK rows above.
    const serialized = projected.map(line => ({ ...line, message_id: presentationId(line.message_id),
      ...(line.reply_to && {reply_to: presentationId(line.reply_to)}) }));
    const identity = { chat_id: row.chat_id, thread_id: row.thread_id, project_id: row.project_id,
      host_id: row.host_id, provider_id: row.provider_id };
    if (request.op === 'export') {
      const file = await backend.request<VerifiedExport>('POST', '/kb/internal/bb/export',
        { ...identity, messages: serialized, format: request.format });
      if (bootstrap.getSession() !== session) { return failure('The active library changed.'); }
      if (file.format !== request.format) { return failure('The export format changed.'); }
      if (receiveExport && file.format === 'markdown' && /^[a-f0-9]{64}$/u.test(file.scope_revision)) {
        receiveExport({ ...identity, file_name: file.file_name, markdown: file.content, scope_revision: file.scope_revision });
      }
      return { kind: 'export', file_name: file.file_name, content: file.content, format: file.format,
        ...(canvasTurns.length && {canvasTurns}) };
    }
    const body: BbChatTuple & { messages: Array<Projection>; message_id?: string; aliases?: Array<string>; page_id?: string } = {
      ...identity, messages: serialized,
    };
    if (answer) {
      body.message_id = presentationId(answer.message_id);
      if (request.op === 'saveAnswer' && request.pageId) {body.page_id = request.pageId;}
      body.aliases = aliases.get(answer.message_id)?.map(presentationId) ?? [];
    }
    const page = await backend.request<KbSavedAnalysis>('POST', request.op === 'saveAnswer' ? '/kb/internal/bb/save-answer' : '/kb/internal/bb/save-chat', body);
    return { kind: 'saved', page };
  } catch (error) {
    if (request.op !== 'export' && error instanceof BbBackendError && error.reason?.trim()) {
      return {kind:'error', code:error.code ?? 'BB_CONTENT_UNAVAILABLE',
        message:error.code ? error.reason + ' (' + error.code + ')' : error.reason};
    }
    return failure('Couldn’t read or save this conversation.');
  }
}

import type { BbChatRequest } from '../../frontend/src/api/bbChat';

import { MAX_MODEL_ID, MAX_REASONING } from '../../frontend/src/api/bbProviders';

const supportedProviders = new Set(['codex', 'acp-hermes-agent', 'acp-opencode']);
export const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const variableId = /^[A-Za-z0-9_][A-Za-z0-9_.:@-]{0,191}$/u;
const id = (value: unknown): value is string => typeof value === 'string' && variableId.test(value);
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
interface InputRecord {
  libraryId?: unknown; accountRevision?: unknown; native?: unknown;
  reader_anchor?: unknown; sources_revision?: unknown;
  startedAt?: unknown; includeHistory?: unknown; sharedFiles?: unknown; version?: unknown;
  limit?: unknown; offset?: unknown; pageId?: unknown;
  segmentId?: unknown; anchorId?: unknown; anchorSeq?: unknown; as_global?: unknown; attachments?: unknown; before?: unknown;
  block_id?: unknown; chatId?: unknown; confirmed?: unknown; context?: unknown; every?: unknown; excluded?:
  unknown; finding_id?: unknown; folder_id?: unknown; format?: unknown; id?: unknown; includeArchived?:
  unknown; input?: unknown; intent?: unknown; items?: unknown; kind?: unknown; label?: unknown; length?:
  unknown; material_id?: unknown; mentions?: unknown; messageId?: unknown; message_id?: unknown; mode?:
  unknown; model?: unknown; never?: unknown; only?: unknown; only_on?: unknown; op?: unknown; pinned?:
  unknown; prefer?: unknown; providerId?: unknown; queuedId?: unknown; quotes?: unknown; reasoning?: unknown;
  requestId?: unknown; scope?: unknown; search?: unknown; searchRules?: unknown; seg?: unknown; selection?:
  unknown; source?: unknown; sources?: unknown; sources_only?: unknown; text?: unknown; text_only?: unknown;
  title?: unknown; topic_id?: unknown; type?: unknown; web?: unknown; web_mode?: unknown; time_window?: unknown;
}
const record = (value: unknown): value is InputRecord => typeof value === 'object' && value !== null && !Array.isArray(value);
const fields = (value: InputRecord, keys: Array<string>) => Object.keys(value).every((key) => keys.includes(key));
const absent = (value: unknown) => value === null || value === undefined;
const optionalId = (value: unknown) => absent(value) || id(value);
const accountRevision = (value: unknown) => absent(value) || (typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value));
const optionalText = (value: unknown, max: number) => absent(value) || text(value, max);
const array = (value: unknown, predicate: (item: unknown) => boolean, max = 32) =>
  Array.isArray(value) && value.length <= max && value.every(predicate);

function sharedFiles(files: unknown) {
  return files === undefined || (Array.isArray(files) && files.length <= 50 && new Set(files).size === files.length
    && files.every(file => typeof file === 'string' && /^file-[0-9a-f]{32}$/u.test(file)));
}

function scope(value: unknown): boolean {
  if (!record(value)) { return false; }
  switch (value.kind) {
    case 'all': case 'explore': return fields(value, ['kind']);
    case 'session': case 'material': return fields(value, ['kind', 'material_id']) && id(value.material_id);
    case 'group': return fields(value, ['kind', 'folder_id']) && id(value.folder_id);
    case 'finding': return fields(value, ['kind', 'finding_id']) && id(value.finding_id);
    case 'topic': return fields(value, ['kind', 'topic_id']) && id(value.topic_id);
    default: return false;
  }
}

function sourceKind(value: unknown): boolean {
  return value === 'material' || value === 'page' || value === 'chat';
}

function input(value: unknown): boolean {
  return record(value) && fields(value, ['text', 'attachments', 'mentions', 'quotes', 'selection', 'text_only', 'reader_anchor', 'sources_revision'])
    && text(value.text, 100_000) && array(value.attachments, id, 50)
    && array(value.mentions, (mention) => record(mention) && fields(mention, ['type', 'id', 'title'])
        && sourceKind(mention.type) && id(mention.id) && text(mention.title, 1000), 50)
    && array(value.quotes, (quote) => record(quote) && fields(quote, ['source', 'id', 'text', 'block_id', 'seg', 'message_id'])
        && sourceKind(quote.source) && id(quote.id) && text(quote.text, 8000)
        && optionalId(quote.block_id) && optionalId(quote.message_id) && (absent(quote.seg) || count(quote.seg)))
    && (absent(value.reader_anchor) || text(value.reader_anchor, 24_000))
    && (absent(value.sources_revision) || (text(value.sources_revision, 64) && /^[0-9a-f]{64}$/u.test(value.sources_revision)))
    && (absent(value.selection) || selection(value.selection))
    && (value.text_only === undefined || typeof value.text_only === 'boolean');
}

function selection(value: unknown): boolean {
  if (record(value) && value.kind === 'text') {
    return fields(value, ['message_id', 'kind', 'text', 'intent'])
      && id(value.message_id) && text(value.text, 8000) && !!value.text.trim()
      && (value.intent === 'wrong' || value.intent === 'explain');
  }
  return record(value) && fields(value, ['message_id', 'block_id', 'kind', 'title', 'items', 'intent'])
    && id(value.message_id) && id(value.block_id) && optionalText(value.title, 1000)
    && (value.kind === 'block' || value.kind === 'diagram' || value.kind === 'study')
    && (value.intent === undefined || value.intent === 'ask' || value.intent === 'explain' || value.intent === 'wrong')
    && array(value.items, (item) => record(item) && fields(item, ['id', 'label']) && id(item.id) && optionalText(item.label, 1000));
}

function context(value: unknown): boolean {
  return record(value) && fields(value, ['open_page_id', 'open_material_id', 'open_study_id', 'open_paper_id'])
    && Object.values(value).every(optionalId);
}

const optionalStrings = (value: unknown, max: number) => value === undefined || array(value, (entry) => text(entry, 300), max);
const optionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean';

function searchRules(value: unknown): boolean {
  return record(value) && fields(value, ['web', 'sources_only', 'sources', 'excluded', 'as_global', 'mode', 'web_mode', 'time_window'])
    && (value.mode === undefined || value.mode === 'library' || value.mode === 'materials' || value.mode === 'wiki' || value.mode === 'agent')
    && (value.web_mode === undefined || value.web_mode === 'ask' || value.web_mode === 'allow' || value.web_mode === 'off')
    && (value.time_window === undefined || value.time_window === 'any' || value.time_window === '5y' || value.time_window === '1y')
    && optionalBoolean(value.sources_only) && optionalBoolean(value.as_global)
    && optionalStrings(value.sources, 30) && optionalStrings(value.excluded, 30)
    && (absent(value.web) || (record(value.web) && fields(value.web, ['never', 'only_on', 'only', 'prefer'])
      && optionalBoolean(value.web.only_on) && optionalStrings(value.web.never, 30)
      && optionalStrings(value.web.only, 30) && optionalStrings(value.web.prefer, 30)));
}

export function isBbChatRequest(value: unknown): value is BbChatRequest {
  if (!record(value)) { return false; }
  if (value.op === 'cancelSend') {
    return fields(value, ['op', 'requestId']) && typeof value.requestId === 'string' && requestId.test(value.requestId);
  }
  if (value.op === 'send' || value.op === 'previewSources') {
    const sending = value.op === 'send';
    return fields(value, ['op', 'chatId', 'input', 'context', 'providerId', 'model', 'reasoning', 'scope', 'mode', 'searchRules',
      ...(sending ? ['requestId', 'startedAt', 'libraryId', 'accountRevision'] : [])])
      && accountRevision(value.accountRevision)
      && (value.libraryId === undefined || id(value.libraryId))
      && (value.chatId === undefined || id(value.chatId))
      && (!sending || (typeof value.requestId === 'string' && requestId.test(value.requestId)))
      && (value.startedAt === undefined || count(value.startedAt))
      && input(value.input) && context(value.context)
      && (value.providerId === undefined || (typeof value.providerId === 'string' && supportedProviders.has(value.providerId)))
      && optionalText(value.model, MAX_MODEL_ID) && optionalText(value.reasoning, MAX_REASONING)
      && (value.scope === undefined || scope(value.scope))
      && (value.searchRules === undefined || searchRules(value.searchRules))
      && (value.mode === undefined || value.mode === 'auto' || value.mode === 'steer');
  }
  if (value.op === 'list') {
    return fields(value, ['op', 'search', 'includeArchived','limit','offset']) && (value.search === undefined || text(value.search, 500))
      && ((value.limit===undefined && value.offset===undefined) ||
        (count(value.limit) && value.limit>0 && value.limit<=100 && count(value.offset) && value.offset<=1_000_000))
      && (value.includeArchived === undefined || typeof value.includeArchived === 'boolean');
  }
  if (!id(value.chatId)) { return false; }
  switch (value.op) {
    case 'snapshot': return fields(value, ['op', 'chatId', 'before']) && (value.before === undefined
      || (record(value.before) && fields(value.before, ['anchorSeq', 'anchorId', 'segmentId', 'native']) && optionalId(value.before.segmentId)
         && count(value.before.anchorSeq) && id(value.before.anchorId) && (absent(value.before.native)
           || (record(value.before.native) && fields(value.before.native, ['anchorSeq', 'anchorId'])
             && count(value.before.native.anchorSeq) && id(value.before.native.anchorId)))));
    case 'stop': return fields(value, ['op', 'chatId', 'requestId']) && (value.requestId === undefined
      || (typeof value.requestId === 'string' && requestId.test(value.requestId)));
    case 'queue': case 'archive': case 'restore': case 'markRead': case 'saveChat': case 'compact':
      return fields(value, ['op', 'chatId']);
    case 'retry': return fields(value, ['op', 'chatId', 'messageId']) && id(value.messageId);
    case 'deleteArchived': return fields(value, ['op', 'chatId', 'confirmed']) && value.confirmed === true;
    case 'saveAnswer': return fields(value, ['op', 'chatId', 'messageId', 'pageId']) && id(value.messageId)
      && (value.pageId === undefined || (typeof value.pageId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(value.pageId)));
    case 'export': return fields(value, ['op', 'chatId', 'format']) &&
      (value.format === 'markdown' || value.format === 'text' || value.format === 'quotes');
    case 'previewContinuation': return fields(value, ['op', 'chatId', 'sharedFiles']) && sharedFiles(value.sharedFiles);
    case 'continueWith':
      return fields(value, ['op', 'chatId', 'requestId', 'providerId', 'model', 'reasoning', 'version', 'includeHistory', 'sharedFiles', 'accountRevision'])
        && accountRevision(value.accountRevision)
        && sharedFiles(value.sharedFiles) && (value.includeHistory === true || value.sharedFiles === undefined)
        && typeof value.requestId === 'string' && requestId.test(value.requestId)
        && typeof value.providerId === 'string' && supportedProviders.has(value.providerId)
        && optionalText(value.model, MAX_MODEL_ID) && optionalText(value.reasoning, MAX_REASONING)
        && typeof value.version === 'string' && /^[a-f0-9]{64}$/u.test(value.version) && typeof value.includeHistory === 'boolean';
    case 'configure': return fields(value, ['op', 'chatId', 'model', 'reasoning', 'providerId'])
      && (value.providerId === undefined || (typeof value.providerId === 'string' && supportedProviders.has(value.providerId)))
      && (value.model !== undefined || value.reasoning !== undefined)
      && optionalText(value.model, MAX_MODEL_ID) && optionalText(value.reasoning, MAX_REASONING);
    case 'rename': return fields(value, ['op', 'chatId', 'title']) && text(value.title, 200) && value.title.trim().length > 0;
    case 'pin': return fields(value, ['op', 'chatId', 'pinned']) && typeof value.pinned === 'boolean';
    case 'queueDelete': case 'queueSend': return fields(value, ['op', 'chatId', 'queuedId']) && id(value.queuedId);
    default: return false;
  }
}

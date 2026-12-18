// The one fake backend of the new interface: an in-memory `FakeWorld` and a router typed by the
// generated contract (`KbEndpoints` from types.gen.ts, made from the backend OpenAPI schema).
// Every handler is keyed by a real backend route and must return that route's generated response
// type, so the fake cannot answer a route the backend does not have or in a shape it does not use.
// Used by component tests (fakeBridge.ts, with vi.fn), the browser smoke (browserFake.ts) and the
// U3 smoke (scripts/u3-smoke/fakeSkaz.ts) — pure, no test-runner imports.
// A fake on the external seam: it proves the UI's handling of contract-shaped answers, not the
// backend's behaviour (that is scripts/kb-shell.smoke.spec.ts on the real backend).

import type { BridgeApi, BridgeRequest, JsonResponse } from '../../api/bridge';
import type { NativeAudioMeta, NativeOpened, NativeSaved, NativeStopped } from '../../api/nativeLive';
import type {
  KbAbout, KbAgents, KbAgentUpdates, KbBlock, KbChat, KbCitation, KbChatEvent, KbChatSummary, KbCorrection, KbDecisions, KbDeletePreview,
  KbDeckPreview, KbDeckRequest, KbDictation, KbEndpoints, KbFolder, KbFragment, KbGraph, KbInstallTask, KbJob, KbKeys, KbLibrary, KbLinkInfo,
  KbMaterial, KbMaterialAdded, KbMaterialGuard, KbMaterialSummary, KbMessage, KbNotification, KbPage, KbPageRef,
  KbPageSummary, KbPrivacy, KbRef, KbRoute, KbSearchResults, KbSettingsHealth, KbSkillEngine, KbSkills, KbSpeechMaterial, KbSpeechSettings,
  KbWikiSettings, KbRecognitionSettings, KbBlockLink, KbHermesProviders, KbAgent, KbDeckView, KbStudyPart, KbStudyCard, KbStudyQuestion, KbStudyReview, KbStudyAgent, KbStudySettings,
  KbWebSearchPart, KbSearchSettings, KbJsonValue, KbExternalItem,
  KbBookmark, KbMaterialSavedFrame, KbRetainedAnswerFrame,
  KbPlayback, KbClip,
} from '../../api/kb/types.gen';
import type { ActivityEntry } from '../settings/ActivityLog';
import { agentUpdateRoutes } from './fakeAgentUpdates';
import { isWaitingPart, partsOf } from '../api/permissions';
import type { AnyMessagePart, KbChatEventP, KbChatSummaryP, KbPermissionEndpoints, KbPermissionPart, KbQuestionPart } from '../api/permissions';
import { isAgentBasis, isRightOption } from '../study/api';
import { meRoutes } from './fakeMe';
import type { FakeMe } from './fakeMe';
import { defaultReview, finishRatedCard, p3StudyRoutes, scoreOf } from './fakeStudyP3';
import { activeDecks, recordStudyGrade, studyOverview, studyPick } from './fakeStudyOverview';
import type { FakeStudyReview } from './fakeStudyOverview';
import { studyShelfRoutes } from './fakeStudyShelf';
import type { FakeShelfRow } from './fakeStudyShelf';
import { applyFakeChatRules, searchRulesRoutes } from './fakeSearchRules';
import type { FakeChatRules } from './fakeSearchRules';

// ---- The world -------------------------------------------------------------------------------

export interface FakeExcluded {
  seg: number;
  found: string;
  reason: string;
  label: string;
  start_ms: number | null;
  restored: boolean;
}

export interface FakeWorld {
  externalTools?: Array<KbExternalItem>;
  /** The backend's full-text index fails (L1): search answers `degraded`. */
  searchDegraded?: boolean;
  /** P2: the wiki block changed since a fix was proposed — «Fix in wiki» turns it stale. */
  wikiFixStale?: boolean;
  library: KbLibrary;
  notifyRules?: KbEndpoints['GET /kb/settings/notifications']['response'];
  folders: Array<KbFolder>;
  materials: Array<KbMaterial>;
  bookmarks?: Array<KbBookmark>;
  paperPages?: Record<string, Array<KbEndpoints['GET /kb/materials/{material_id}/pages/{page}']['response']>>;
  presentations?: Record<string, KbEndpoints['GET /kb/materials/{material_id}/slides']['response']>;
  figures?: Record<string, KbEndpoints['GET /kb/materials/{material_id}/figures']['response']['figures']>;
  textRegions?: Record<string, KbEndpoints['GET /kb/materials/{material_id}/text-regions']['response']>;
  displays?: Record<string, KbEndpoints['GET /kb/materials/{material_id}/display']['response']>;
  annotations?: KbEndpoints['GET /kb/materials/{material_id}/annotations']['response']['annotations'];
  playback?: Record<string, KbPlayback>;
  clips?: Record<string, Array<KbClip>>;
  savedFrames?: Record<string, Array<{ meta: KbMaterialSavedFrame; image: KbRetainedAnswerFrame }>>;
  publicationYears?: Record<string, number>;
  corrections: Array<KbCorrection>;
  /** Fragments left out as instructions to an AI, by material. */
  excluded: Record<string, Array<FakeExcluded>>;
  pages: Array<KbPage>;
  noteDrafts?: Record<string, KbEndpoints['POST /kb/materials/{material_id}/note-drafts']['response']>;
  revisions?: Record<string, Array<KbPage>>;
  graph: KbGraph;
  jobs: Array<KbJob>;
  recordings: Record<string, KbSpeechMaterial>;
  lastFolderId: string;
  // Chats (C1)
  chats: Array<KbChat>;
  contextParts?: Record<string, KbEndpoints['GET /kb/chats/{chat_id}/context-parts']['response']['parts']>;
  /** Per chat: every event so far (the long poll answers those after `after`). */
  chatEvents: Record<string, Array<KbChatEvent>>;
  listCursor: number;
  listChanges: Array<{ seq: number; chat: KbChatSummary }>;
  /** Answers stay "streaming" until `finishAnswer` (to see Stop, the answering indicator…). */
  hold: boolean;
  pendingAnswers: Record<string, Array<KbChatEvent>>;
  // Notifications (W2)
  notifications: Array<KbNotification>;
  notificationSeq: number;
  // Settings, agents (S3, A2, D1)
  agents: KbAgents;
  /** Hermes' providers in SKAZ's folder (0.3.1 K1/K3). */
  hermesProviders: KbHermesProviders;
  /** Accounts & keys v3: how each sign-in started here ends (default: it goes through). */
  signIns?: Partial<Record<string, 'waiting' | 'done' | 'failed'>>;
  installTasks: Record<string, KbInstallTask>;
  keys: KbKeys;
  speech: KbSpeechSettings;
  wiki: KbWikiSettings;
  decisions: KbDecisions;
  privacy: KbPrivacy;
  about: KbAbout;
  health: KbSettingsHealth;
  /** What `bridge.dictate` answers (main → POST /kb/dictation). */
  dictation: { text: string } | { status: number; detail: string };
  // Old routes the recording reuses (frontend/src/audio pipeline)
  settings: Record<string, KbJsonValue>;
  /** Unstable words of the live recording (GET /kb/recordings/{id}/live → partial). */
  liveTail: string;
  /**
   * Continuous speech: final words of a monologue that hasn't closed (no pause, no other speaker).
   * Set, the recording's material doesn't grow — the words come only through `live` (`monologues`).
   */
  liveOpen?: string;
  /** `GET /logs`: the technical activity log (absent = nothing ran yet). */
  activity?: { entries: Array<ActivityEntry>; capacity: number; dropped: number };
  /** The recording's stream state in the same answer (`stream`); absent = streaming. */
  liveTranscription?: 'connecting' | 'reconnecting' | 'streaming' | 'unavailable' | 'inactive';
  /** One-off failures: "METHOD /path" → status + detail. */
  failures: Record<string, { status: number; detail: string }>;
  /** Route prefixes this backend lacks (answer 404 "Not Found", as FastAPI does): an older or broken backend. */
  missing?: Array<string>;
  /** Every request served, for assertions. */
  log: Array<{ method: string; path: string; body?: unknown }>;
  /** U1: what SKAZ's agent update checks found (absent = nothing yet). */
  agentUpdates?: KbAgentUpdates;
  seq: number;
  /** Wiki/index.md and Wiki/log.md (absent = just their headings). */
  wikiFiles?: Partial<Record<'index' | 'log', { text: string; links: Array<KbBlockLink> }>>;
  /** Export targets that already hold files: path → number of entries (absent = empty). */
  exportFolders?: Record<string, number>;
  /** Settings → Models → Recognition check (absent = same as the wiki pages). */
  recognition?: KbRecognitionSettings;
  /** Fixed clock of the fixtures (ISO), or null to follow the real clock (scenes with "Today"). */
  now: string | null;
  /** What a new streamed answer cites (defaults: the first concept page, the last fragment of the first material). */
  answerPage?: KbPageRef;
  answerCite?: KbCitation;
  /** 0.3.1 P: kinds allowed without a question per chat («Allow in this chat»). */
  permissionGrants?: Record<string, Array<string>>;
  /** W-2: chats whose web search is allowed without a question → since when (ISO). */
  webGrants?: Record<string, string>;
  /** N7: Settings → Search (absent = no rules) and one chat's changes. */
  searchSettings?: KbSearchSettings;
  chatSearchRules?: Record<string, FakeChatRules>;
  /** D (decision 9): what «Save to wiki» left out, by answer id (one answer) or chat id (whole chat). */
  saveWarnings?: Record<string, string>;
  /** 0.3.1 P: permissions whose Undo the backend refuses (page changed since) → the reason. */
  undoRefusals?: Record<string, string>;
  /** 0.3.1 H: SKAZ skills switched off (absent = every skill on, as the backend's default). */
  skillsOff?: Array<string>;
  /** 0.3.1 S: saved decks (the deck page), by page id. */
  decks?: Record<string, KbDeckView>;
  /** N4-8: where saved decks and tests stand; a page without a row is opened lately, not archived. */
  studyShelf?: Record<string, FakeShelfRow>;
  /** 0.3.1 S: new cards per day and folder (absent = 20, the backend's default). */
  studyNewPerDay?: number;
  studyExamDate?: string | null;
  /** Study model (absent = same as chats). */
  studyAgent?: KbStudyAgent | null;
  studyReviews?: Array<FakeStudyReview>;
  /** 0.3.1 S: what the agent says of an open answer (absent = "partly"); `hold` keeps it checking. */
  judge?: { verdict: 'right' | 'partly' | 'wrong'; missing: string; comment: string; hold?: boolean; checked_by?: string };
  /** P3-a: the agent's review of an open answer (absent with `judge` absent = `defaultReview`). */
  review?: KbStudyReview;
  /** P3-a «I did say this»: what the agent says on a recheck (absent = it still misses the idea). */
  recheck?: { status: 'covered' | 'partial' | 'missing'; note: string };
  /** N6 «Я» (Me): skills, versions and agent edits (absent = the three built-ins, empty, on). */
  me?: FakeMe;
}

/** A failed request: HTTP status + the backend's plain-English `detail`. */
export class FakeHttpError extends Error {
  constructor(readonly status: number, readonly detail: string) {
    super(detail);
  }
}

const fail = (status: number, detail: string): never => { throw new FakeHttpError(status, detail); };

// ---- Small builders shared with fixtures.ts ----------------------------------------------------

export function fragment(materialId: string, seg: number, text: string, extra: Partial<KbFragment> = {}): KbFragment {
  return {
    id: `${materialId}-f${seg}`, seg, text, start_ms: null, end_ms: null, speaker: null, page: null, index: seg - 1,
    role: 'paragraph', level: null, original_text: null, corrections: [], ...extra,
  };
}

export function materialWiki(state: KbMaterial['wiki']['state'], extra: Partial<KbMaterial['wiki']> = {}): KbMaterial['wiki'] {
  return { state, note_page_id: null, concept_count: 0, job_id: null, error: null, error_code: null, ...extra };
}

export function block(id: string, kind: KbBlock['kind'], section: string | null, text: string,
  citations: KbBlock['citations'] = [], owner: KbBlock['owner'] = kind === 'user_note' ? 'user' : 'agent'): KbBlock {
  return { id, kind, owner, marked: true, section, text, hash: id, citations };
}

export function pageRef(p: Pick<KbPage, 'id' | 'kind' | 'title'>): KbPageRef {
  return { id: p.id, kind: p.kind, title: p.title };
}

function folderName(world: FakeWorld, id: string): string {
  return world.folders.find((f) => f.id === id)?.name ?? '';
}

export function summaryOf(world: FakeWorld, m: KbMaterial): KbMaterialSummary {
  return {
    id: m.id, title: m.title, kind: m.kind, status: m.status, folder_id: m.folder_id, languages: m.languages,
    created_at: m.created_at, fragment_count: m.fragments.length, wiki_state: m.wiki.state, folder_name: folderName(world, m.folder_id),
  };
}

/** The whole material as GET /kb/materials/{id} answers (folder name and counts kept current). */
function materialView(world: FakeWorld, m: KbMaterial): KbMaterial {
  const excluded = (world.excluded[m.id] ?? []).filter((x) => !x.restored).length;
  return { ...structuredClone(m), ...summaryOf(world, m), excluded_count: excluded };
}

function pageSummary(p: KbPage): KbPageSummary {
  return { id: p.id, kind: p.kind, title: p.title, original: p.original, aliases: p.aliases, folders: p.folders, sources: p.sources, language: p.language };
}

function chatSummary(c: KbChat): KbChatSummary {
  const { messages: _m, cursor: _c, ...rest } = c;
  void _m; void _c;
  // 0.3.1 P: a permission or a question waits for the user somewhere in the chat.
  const summary: KbChatSummaryP = { ...rest, waiting_for_user: c.messages.some((m) => partsOf(m).some(isWaitingPart)) };
  return summary;
}

/** The world's time now: the fixed clock, or the real one. */
const stamp = (world: FakeWorld) => world.now ?? new Date().toISOString();
/** A time for something new: on a fixed clock each new thing is a minute later than the last. */
const clock = (world: FakeWorld, step = world.seq) => (world.now ? new Date(Date.parse(stamp(world)) + step * 60_000).toISOString() : new Date().toISOString());

// ---- Materials ------------------------------------------------------------------------------

function findMaterial(world: FakeWorld, id: string): KbMaterial {
  return world.materials.find((m) => m.id === id) ?? fail(404, 'Material not found.');
}

function newMaterial(world: FakeWorld, title: string, kind: KbMaterial['kind'], folderId: string, status: KbMaterial['status'], text: Array<string>): KbMaterial {
  const id = `m-new${++world.seq}`;
  const m: KbMaterial = {
    id, title, kind, status, folder_id: folderId, languages: ['en'], created_at: clock(world), fragment_count: text.length,
    wiki_state: 'not_in_wiki', folder_name: folderName(world, folderId), origin: null,
    fragments: text.map((t, i) => fragment(id, i + 1, t)), correction_counts: { applied: 0, doubtful: 0 }, translation: null,
    wiki: materialWiki(status === 'ready' ? 'not_in_wiki' : 'processing'), excluded_count: 0,
  };
  world.materials.unshift(m);
  world.lastFolderId = folderId;
  return m;
}

function added(world: FakeWorld, m: KbMaterial): KbMaterialAdded {
  return { material: summaryOf(world, m), excluded_count: 0, hidden_count: 0, failure_reason: null, video: null, video_failure_reason: null };
}

function newJob(world: FakeWorld, kind: KbJob['kind'], materialId: string | null, state: KbJob['state'] = 'done', label: string = kind): KbJob {
  const job: KbJob = {
    id: `j${++world.seq}`, kind, material_id: materialId, state, step: state === 'done' ? 'done' : 'reading', label, error: null, error_code: null, can_retry: false,
    progress: { parts_total: 1, parts_done: state === 'done' ? 1 : 0, concepts_found: 0, blocks_written: 0, blocks_dropped: 0, blocks_blocked: 0, concepts_created: 0, concepts_updated: 0 },
    execution: null, journal: [], created_at: stamp(world), updated_at: stamp(world), partial_wiki: null,
  };
  world.jobs.push(job);
  return job;
}

function speechView(m: KbMaterial, sessionId: string, recording: KbSpeechMaterial['recording_state']): KbSpeechMaterial {
  const { kind } = m;
  if (kind !== 'audio' && kind !== 'recording' && kind !== 'video' && kind !== 'video_link') {
    return fail(422, 'This material does not contain recorded speech.');
  }
  return {
    material_id: m.id, session_id: sessionId, kind, title: m.title, folder_id: m.folder_id,
    status: m.status, fragment_count: m.fragments.length, created_at: m.created_at, recording_state: recording,
    import_state: null, import_stage: null, error: null,
  };
}

function guardOf(world: FakeWorld, materialId: string): KbMaterialGuard {
  const list = world.excluded[materialId] ?? [];
  return {
    material_id: materialId,
    excluded: list.filter((x) => !x.restored).map((x) => ({
      seg: x.seg, id: `${materialId}-x${x.seg}`, reason: x.reason, rules: ['instruction'], score: 0.9, found: x.found,
      location: { index: x.seg, page: null, start_ms: x.start_ms, label: x.label }, text_hash: 'h', detected_at: stamp(world),
    })),
    restored: list.filter((x) => x.restored).map((x) => ({ seg: x.seg, text_hash: 'h', restored_at: stamp(world) })),
    hidden: [], failure_reason: null,
  };
}

function deletePreview(world: FakeWorld, m: KbMaterial): KbDeletePreview {
  const touched = world.pages.filter((p) => p.blocks.some((b) => b.citations.some((c) => c.material_id === m.id)));
  return {
    material_id: m.id, title: m.title,
    claims_removed: touched.reduce((n, p) => n + p.blocks.filter((b) => b.citations.length > 0 && b.citations.every((c) => c.material_id === m.id)).length, 0),
    claims_kept: 1,
    pages_changed: touched.filter((p) => p.kind !== 'note').map(pageRef),
    pages_removed: touched.filter((p) => p.kind === 'note').map(pageRef),
    connections_removed: 2,
    user_notes_kept: 1,
  };
}

/** Classify like decision 40: four video hosts, PDF by extension, everything else is a site. */
export function classifyFake(url: string): KbLinkInfo {
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* invalid */ }
  const video = /(^|\.)(youtube\.com|youtu\.be|vk\.com|vkvideo\.ru|rutube\.ru|vimeo\.com)$/.test(host);
  const info: KbLinkInfo = {
    // Labels as the backend makes them (`sources/links.py`): "YouTube · 1:04:00", "habr.com · article".
    kind: video ? 'video' : /\.pdf$/i.test(url) ? 'pdf' : 'site', url, domain: host,
    label: video ? 'YouTube · 1:04:00' : /\.pdf$/i.test(url) ? `${host} · PDF` : `${host} · article`,
    platform: video ? 'youtube' : null, video_id: null, title: video ? 'Seminar on entropy' : null,
    duration_ms: video ? 64 * 60_000 : null, supported: true, note: null, embedded_video: null,
  };
  if (/embed/.test(url)) {
    info.embedded_video = { ...info, kind: 'video', platform: 'youtube', title: 'Embedded talk', duration_ms: 20 * 60_000 };
  }
  return info;
}

function applyCorrection(world: FakeWorld, c: KbCorrection, action: 'revert' | 'accept' | 'keep' | 'reapply') {
  const from: Record<typeof action, KbCorrection['state']> = { revert: 'applied', accept: 'doubtful', keep: 'doubtful', reapply: 'reverted' };
  if (c.state !== from[action]) {
    fail(409, 'This correction has already been decided.');
  }
  const m = world.materials.find((x) => x.id === c.material_id);
  const f = m?.fragments.find((x) => x.seg === c.seg);
  const counts = m?.correction_counts ?? { applied: 0, doubtful: 0 };
  if (action === 'revert') { c.state = 'reverted'; if (f) { f.text = f.text.replace(c.after, c.before); } counts.applied -= 1; }
  if (action === 'accept' || action === 'reapply') {
    if (action === 'accept') {
      counts.doubtful -= 1;
    }
    c.state = 'applied'; if (f) { f.text = f.text.replace(c.before, c.after); } counts.applied += 1;
  }
  if (action === 'keep') { c.state = 'kept'; counts.doubtful -= 1; }
  c.decided_at = stamp(world);
  return { correction: structuredClone(c), affected_blocks: action === 'keep' ? 0 : 2, job: null };
}

// ---- Chats ----------------------------------------------------------------------------------

function findChat(world: FakeWorld, id: string): KbChat {
  return world.chats.find((c) => c.id === id) ?? fail(404, 'Chat not found.');
}

function pushEvent(world: FakeWorld, chatId: string, event: Omit<KbChatEvent, 'seq'>): void {
  const list = (world.chatEvents[chatId] ??= []);
  const c = world.chats.find((x) => x.id === chatId);
  const seq = (c?.cursor ?? 0) + 1;
  if (c) {
    c.cursor = seq;
  }
  list.push({ ...event, seq });
}

/** SKAZ's own thread of the blocks opened from the wiki (bug 1): the backend's `WIKI_STUDY_CHAT_ID`. */
export const WIKI_STUDY_CHAT = 'chat-wiki-study';

function setArchived(world: FakeWorld, chatId: string, archived: boolean) {
  const chat = findChat(world, chatId);
  if (chatId === WIKI_STUDY_CHAT) { return fail(404, 'Chat not found.'); }
  if (chat.state === 'answering') { return fail(409, 'The agent is still answering in this chat.'); }
  chat.archived = archived;
  touchList(world, chat);
  return chatSummary(chat);
}

function touchList(world: FakeWorld, c: KbChat): void {
  world.listCursor += 1;
  world.listChanges.push({ seq: world.listCursor, chat: chatSummary(c) });
}

function applyToMessage(m: KbMessage, e: Omit<KbChatEvent, 'seq'>): void {
  if (e.type === 'delta' && e.text) {
    const last = m.parts.at(-1);
    if (last && last.type === 'text') {
      last.text += e.text;
    }
    else {
      m.parts.push({ type: 'text', text: e.text });
    }
  } else if (e.type === 'part' && e.part) {
    m.parts.push(e.part);
  } else if (e.type === 'part_update' && e.part) {
    const part = e.part;
    const i = partsOf(m).findIndex((p) => 'id' in p && 'id' in part && p.id === part.id);
    if (i >= 0) {
      m.parts[i] = e.part;
    }
  } else if ((e.type === 'state' || e.type === 'message') && e.message) {
    Object.assign(m, e.message);
  }
}

function emit(world: FakeWorld, c: KbChat, events: Array<Omit<KbChatEvent, 'seq'>>): void {
  for (const e of events) {
    pushEvent(world, c.id, e);
    const m = c.messages.find((x) => x.id === e.message_id);
    if (m) {
      applyToMessage(m, e);
    }
  }
}

export function chatMessage(id: string, seq: number, role: KbMessage['role'], at: string, parts: KbMessage['parts'],
  extra: Partial<KbMessage> = {}): KbMessage {
  return {
    id, seq, role, created_at: at, engine: role === 'assistant' ? 'claude_code' : null,
    model: role === 'assistant' ? 'claude-opus-5-5' : null, state: 'done', parts, failure: null, saved_page_id: null,
    input: role === 'user' ? { text: parts.map((p) => (p.type === 'text' ? p.text : '')).join(''), mentions: [], quotes: [], attachments: [] } : null,
    ...extra,
  };
}

/** What a streamed answer says: text, a page chip and a source chip of the world, when it has them. */
function answerEvents(world: FakeWorld, id: string, question: string): Array<Omit<KbChatEvent, 'seq'>> {
  if (/limit/i.test(question)) {
    return [{ type: 'state', message_id: id, message: null, text: 'limit' }];
  }
  const concept = world.pages.find((p) => p.kind === 'concept');
  const page = world.answerPage ?? (concept ? pageRef(concept) : null);
  const cited = world.materials.find((m) => m.fragments.length > 0);
  const last = cited?.fragments.at(-1);
  const citation: KbCitation | null = world.answerCite ?? (cited && last ? {
    material_id: cited.id, seg: last.seg, available: true, material_title: cited.title, start_ms: last.start_ms, end_ms: last.end_ms, page: last.page, quote: null,
  } : null);
  const events: Array<Omit<KbChatEvent, 'seq'>> = [{ type: 'delta', message_id: id, text: 'Cross-entropy is Shannon entropy applied to the model’s error ' }];
  if (page) {
    events.push({ type: 'part', message_id: id, part: { type: 'page', page, block_id: null } });
  }
  if (citation) {
    events.push({ type: 'delta', message_id: id, text: '. See the classifier example ' }, { type: 'part', message_id: id, part: { type: 'cite', citation } });
  }
  events.push({ type: 'delta', message_id: id, text: '.' });
  return events;
}

const finishers = new WeakMap<FakeWorld, Record<string, () => void>>();

function startAnswer(world: FakeWorld, c: KbChat, question: string): KbMessage {
  const id = `${c.id}-a${++world.seq}`;
  const assistant: KbMessage = {
    id, seq: (c.messages.at(-1)?.seq ?? 0) + 1, role: 'assistant', created_at: clock(world), engine: c.engine,
    model: c.model, state: 'streaming', parts: [], failure: null, saved_page_id: null, input: null,
  };
  c.messages.push(assistant);
  c.state = 'answering';
  pushEvent(world, c.id, { type: 'message', message_id: id, message: structuredClone(assistant) });
  const rest = answerEvents(world, id, question);
  const finish = () => {
    const queued = world.pendingAnswers[c.id] ?? rest;
    delete world.pendingAnswers[c.id];
    delete finishers.get(world)?.[c.id];
    const m = findMessage(c, id);
    if (queued[0]?.text === 'limit') {
      emit(world, c, [{ type: 'state', message_id: id, message: {
        ...structuredClone(m), state: 'interrupted', failure: { kind: 'limit', message: 'ChatGPT subscription limit reached.', retry_at: '2026-10-15T18:00:00Z', code: null },
      } }]);
    } else {
      emit(world, c, queued);
      emit(world, c, [{ type: 'state', message_id: id, message: { ...structuredClone(m), state: 'done' } }]);
    }
    c.state = 'idle';
    c.last_preview = m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('').slice(0, 80);
    c.updated_at = clock(world);
    touchList(world, c);
  };
  const map = finishers.get(world) ?? {};
  finishers.set(world, map);
  map[c.id] = finish;
  if (world.hold) {
    world.pendingAnswers[c.id] = rest.map((e) => ({ ...e, seq: 0 }));
  }
  else {
    finish();
  }
  return assistant;
}

/** Let a held answer finish (all its remaining events become visible to the next poll). */
/** The backend's speech problem `speech-soniox-consent` and the Soniox privacy flow (S3, review B2 #6). */
export function syncSpeechConsent(w: FakeWorld): void {
  const speech = w.health.sections.find((s) => s.id === 'speech');
  const needed = w.speech.provider === 'soniox' && !w.speech.cloud_consent;
  if (speech) {
    speech.problems = speech.problems.filter((p) => p.id !== 'speech-soniox-consent');
    if (needed) {
      speech.problems.push({
        id: 'speech-soniox-consent', severity: 'error', title: 'Sending audio to Soniox is off',
        reason: 'Speech goes to Soniox, but sending audio to the cloud isn’t allowed. Allowing it sends the audio of recordings, imported media and dictation to Soniox for recognition.',
        still_works: 'Everything except new speech recognition.', stopped: 'New recordings, imports and dictation aren’t recognised.', progress: null,
        actions: [{ id: 'allow_soniox', label: 'Allow sending audio to Soniox', primary: true }, { id: 'use_local', label: 'Recognise on this Mac', primary: false }],
      });
    }
    speech.state = speech.problems.some((p) => p.severity === 'error') ? 'error' : speech.problems.length ? 'warning' : 'ok';
  }
  for (const flow of w.privacy.flows) {
    if (/soniox/i.test(flow.where)) { flow.enabled = w.speech.provider === 'soniox' && w.speech.cloud_consent;
  } }
}

/** The backend's `/kb/settings/skills` (0.3.1 H): the pinned Humanizer, its state per agent from the agents. */
export function fakeSkills(w: FakeWorld): KbSkills {
  const enabled = !(w.skillsOff ?? []).includes('humanizer');
  const engines = w.agents.agents.map((a): KbSkillEngine => {
    if (!enabled) {
      return { engine: a.id, state: 'off', reason: null };
    }
    if (a.state === 'ready' || a.state === 'signed_out') {
      return { engine: a.id, state: 'loaded', reason: null };
    }
    if (a.state === 'not_installed') {
      return { engine: a.id, state: 'not_loaded', reason: `${a.name} is not installed.` };
    }
    if (a.state === 'outdated') {
      return { engine: a.id, state: 'not_loaded', reason: `This ${a.name} version isn't supported. Update it.` };
    }
    return { engine: a.id, state: 'not_loaded', reason: `SKAZ couldn't check ${a.name}.` };
  });
  return {
    skills: [{
      id: 'humanizer', name: 'Humanizer', version: '3.1.0', license: 'MIT',
      source_url: 'https://github.com/blader/humanizer', enabled, engines,
    }],
  };
}

export function finishAnswer(world: FakeWorld, chatId: string): void {
  finishers.get(world)?.[chatId]?.();
}

function chatMatches(c: KbChat, q: string): boolean {
  const needle = q.toLocaleLowerCase();
  return c.title.toLocaleLowerCase().includes(needle) || c.last_preview.toLocaleLowerCase().includes(needle);
}

function snippet(text: string, q: string) {
  const i = text.toLocaleLowerCase().indexOf(q.toLocaleLowerCase());
  if (!q || i < 0) {
    return [{ text, match: false }];
  }
  return [
    { text: text.slice(0, i), match: false },
    { text: text.slice(i, i + q.length), match: true },
    { text: text.slice(i + q.length), match: false },
  ].filter((p) => p.text);
}

/** ⌘K: pages and materials by title; fragments and blocks containing the words. */
function search(world: FakeWorld, q: string): KbSearchResults {
  const needle = q.toLocaleLowerCase().trim();
  const has = (t: string) => needle.length > 0 && t.toLocaleLowerCase().includes(needle);
  // Decks and tests are no part of a wiki search (N4-7).
  const wiki = world.pages.filter((p) => p.kind !== 'deck' && p.kind !== 'test');
  const pages = wiki.filter((p) => has(p.title)).map((p) => ({ id: p.id, title: p.title, kind: p.kind, matched_alias: null }));
  const materials = world.materials.filter((m) => has(m.title)).map((m) => ({
    id: m.id, title: m.title, kind: m.kind, folder_id: m.folder_id, folder_name: folderName(world, m.folder_id), created_at: m.created_at, snippet: snippet(m.title, q),
  }));
  const fragments = world.materials.flatMap((m) => m.fragments.filter((f) => has(f.text)).slice(0, 1).map((f) => ({
    material_id: m.id, material_title: m.title, material_kind: m.kind, seg: f.seg, start_ms: f.start_ms, page: f.page, snippet: snippet(f.text, q),
  }))).slice(0, 5);
  const blocks = wiki.flatMap((p) => p.blocks.filter((b) => has(b.text)).slice(0, 1).map((b) => ({
    page_id: p.id, page_title: p.title, page_kind: p.kind, block_id: b.id, kind: b.kind, owner: b.owner, snippet: snippet(b.text, q),
  }))).slice(0, 5);
  return { query: q, pages, blocks, fragments, materials, counts: { wiki: pages.length + blocks.length, materials: materials.length + fragments.length, chats: 0 }, degraded: world.searchDegraded === true };
}

// ---- Notifications --------------------------------------------------------------------------

function bump(world: FakeWorld, n: KbNotification): void {
  world.notificationSeq += 1;
  n.seq = world.notificationSeq;
}

// ---- Agent permissions and questions (0.3.1 phase P) --------------------------------------------

type FakeWaiting<T> = { chat: KbChat; message: KbMessage; part: T };

function findPart(w: FakeWorld, type: 'permission', id: string): FakeWaiting<KbPermissionPart>;
function findPart(w: FakeWorld, type: 'question', id: string): FakeWaiting<KbQuestionPart>;
function findPart(w: FakeWorld, type: 'permission' | 'question', id: string): FakeWaiting<KbPermissionPart | KbQuestionPart> {
  for (const chat of w.chats) {
    for (const message of chat.messages) {
      const part = partsOf(message).find((p) => p.type === type && p.id === id);
      if (part?.type === 'permission' || part?.type === 'question') {
        return { chat, message, part };
      }
    }
  }
  return fail(404, type === 'permission' ? 'Permission request not found.' : 'Question not found.');
}

/** A part changed: `part_update` with the whole part; an answer that waited for nothing else goes on (here: ends). */
function updated(w: FakeWorld, { chat, message, part }: FakeWaiting<AnyMessagePart>): void {
  const event: Omit<KbChatEventP, 'seq'> = { type: 'part_update', message_id: message.id, part: structuredClone(part) };
  pushEvent(w, chat.id, event);
  if (message.state === 'streaming' && !partsOf(message).some(isWaitingPart)) {
    emit(w, chat, [{ type: 'state', message_id: message.id, message: { ...structuredClone(message), state: 'done' } }]);
    chat.state = 'idle';
  }
  touchList(w, chat);
}

/** The user wrote instead of picking: a waiting question closes as «superseded» (Q-A2). */
function supersedeQuestions(w: FakeWorld, c: KbChat): void {
  for (const message of c.messages) {
    for (const part of partsOf(message)) {
      if (part.type !== 'question' || part.status !== 'pending') {
        continue;
      }
      part.status = 'superseded';
      updated(w, { chat: c, message, part });
    }
  }
}

type PSpec<R extends keyof KbPermissionEndpoints> = KbPermissionEndpoints[R];
type PEntry<R extends keyof KbPermissionEndpoints> = readonly [PSpec<R>['status'], (world: FakeWorld, call: {
  path: PSpec<R>['path']; query: Partial<PSpec<R>['query']>; body: PSpec<R>['body'];
}) => PSpec<R>['response']];

/**
 * Phase-P routes, kept apart from ROUTES only for readability;
 * FAKE_ROUTES (the IPC-policy check) includes them.
 */
const PERMISSION_ROUTES = {
  'POST /kb/permissions/{permission_id}/decide': [200, (w, { path, body }) => {
    const found = findPart(w, 'permission', path.permission_id);
    const { part, chat } = found;
    if (!['allow', 'allow_chat', 'deny'].includes(body.decision)) {
      fail(422, 'Unknown decision.');
    }
    if ((body.reason ?? '').length > 500) {
      fail(422, 'The reason is longer than 500 characters.');
    }
    if (body.decision === 'allow_chat' && part.kind === 'delete') {
      fail(422, 'Deleting a page always asks.');
    }
    if (part.status !== 'pending') {
      fail(409, 'This request was already answered.');
    }
    part.status = body.decision === 'deny' ? 'denied' : 'allowed';
    part.reason = body.decision === 'deny' ? (body.reason?.trim() || null) : null;
    if (body.decision === 'allow_chat') {
      const grants = (w.permissionGrants ??= {});
      grants[chat.id] = [...new Set([...(grants[chat.id] ?? []), part.kind])];
    }
    updated(w, found);
    return structuredClone(part);
  }],
  'POST /kb/permissions/{permission_id}/undo': [200, (w, { path }) => {
    const found = findPart(w, 'permission', path.permission_id);
    if (found.part.status !== 'allowed') {
      fail(409, 'Only an applied change can be undone.');
    }
    const refusal = w.undoRefusals?.[found.part.id];
    if (refusal) {
      fail(409, refusal);
    }
    found.part.status = 'undone';
    updated(w, found);
    return structuredClone(found.part);
  }],
  'POST /kb/questions/{question_id}/answer': [200, (w, { path, body }) => {
    const found = findPart(w, 'question', path.question_id);
    const { part, chat } = found;
    const index = body.option_index ?? null;
    const text = body.text?.trim() ?? '';
    if (index === null && !text) {
      fail(422, 'Pick an option or write an answer.');
    }
    const option = index === null ? undefined : part.options[index];
    if (index !== null && !option) {
      fail(422, 'There is no such option.');
    }
    if (part.status === 'answered' || part.status === 'cancelled') {
      fail(409, 'This question is already closed.');
    }
    const late = part.status === 'superseded';
    part.status = 'answered';
    part.answer = option?.label ?? text;
    updated(w, found);
    if (late) {
      // A pick after the user wrote their own message goes to the agent as a new message (Q-A2).
      const said = `Answer to the question: ${part.answer}`;
      const user = chatMessage(`${chat.id}-u${++w.seq}`, (chat.messages.at(-1)?.seq ?? 0) + 1, 'user', clock(w), [{ type: 'text', text: said }]);
      chat.messages.push(user);
      pushEvent(w, chat.id, { type: 'message', message_id: user.id, message: structuredClone(user) });
      touchList(w, chat);
    }
    return structuredClone(part);
  }],
} satisfies { [R in keyof KbPermissionEndpoints]: PEntry<R> };

// ---- Flashcards and tests (0.3.1 phase S) -------------------------------------------------------

type FakeStudy = { chat: KbChat; message: KbMessage; part: KbStudyPart };

function normalizeCard(c: KbStudyCard): KbStudyCard {
  const basis = isAgentBasis(c) ? 'agent' : 'source';
  c.basis = basis;
  if (basis === 'agent') {
    c.citations = [];
  }
  return c;
}

function normalizeQuestion(q: KbStudyQuestion): KbStudyQuestion {
  const basis = isAgentBasis(q) ? 'agent' : 'source';
  q.basis = basis;
  if (basis === 'agent') {
    q.citations = [];
  }
  for (const o of q.options) {
    o.right = isRightOption(q, o);
    o.origin = basis === 'agent' || o.origin === 'agent' ? 'agent' : 'source';
  }
  return q;
}

function normalizeStudyPart(part: KbStudyPart): KbStudyPart {
  part.cards.forEach(normalizeCard);
  part.questions.forEach(normalizeQuestion);
  return part;
}

function findStudy(w: FakeWorld, id: string): FakeStudy {
  for (const chat of w.chats) {
    for (const message of chat.messages) {
      const part = partsOf(message).find((p) => p.type === 'study' && p.id === id);
      if (part?.type === 'study') {
        return { chat, message, part: normalizeStudyPart(part) };
      }
    }
  }
  return fail(404, 'This deck or test is no longer in the chat.');
}

/** A block changed: `part_update` with the whole block, the answer back. */
function studyChanged(w: FakeWorld, found: FakeStudy): KbStudyPart {
  normalizeStudyPart(found.part);
  found.part.total = found.part.kind === 'deck' ? found.part.cards.length : found.part.questions.length;
  const counts = { new: 0, learning: 0, known: 0, hard: 0 };
  for (const c of found.part.cards) {
    counts[c.group] += 1;
  }
  found.part.groups = counts;
  const event: Omit<KbChatEventP, 'seq'> = { type: 'part_update', message_id: found.message.id, part: structuredClone(found.part) };
  pushEvent(w, found.chat.id, event);
  touchList(w, found.chat);
  return structuredClone(found.part);
}

function studyCardsOf(w: FakeWorld, pageId: string): Array<KbStudyCard> {
  return w.decks?.[pageId]?.cards ?? fail(404, 'This page is not a deck.');
}

function markCards(w: FakeWorld, cards: Array<KbStudyCard>, ids: Array<string>, mark: string): void {
  for (const c of cards) {
    if (!ids.includes(c.id)) {
      continue;
    }
    if (mark === 'hide') { c.suspended = true; c.group = c.marked_hard ? 'hard' : 'known'; }
    if (mark === 'unhide') {
      c.suspended = false;
    }
    if (mark === 'hard') { c.marked_hard = true; c.group = 'hard'; }
    if (mark === 'unhard') { c.marked_hard = false; c.group = c.state === 'new' ? 'new' : 'learning'; }
    if (mark === 'known') { recordStudyGrade(w, c, 'mark', 'easy'); }
    if (mark === 'unclear' || mark === 'clear') { c.unclear = mark === 'unclear'; } // P3-b: never FSRS
  }
}

function deckView(w: FakeWorld, pageId: string): KbDeckView {
  const deck = w.decks?.[pageId] ?? fail(404, 'This page is not a deck.');
  deck.cards.forEach(normalizeCard);
  const counts = { new: 0, learning: 0, known: 0, hard: 0 };
  for (const c of deck.cards) {
    counts[c.group] += 1;
  }
  deck.groups = counts;
  deck.due = deck.cards.filter(c => !c.suspended && c.due && Date.parse(c.due) <= Date.parse(stamp(w))).length;
  deck.unclear = deck.cards.filter((c) => c.unclear).length;
  return structuredClone(deck);
}

function studySavedBlocks(part: KbStudyPart): Array<KbBlock> {
  if (part.kind === 'deck') {
    return part.cards.flatMap((c) => [
      block(c.id, 'from_source', 'Cards', `${c.question}::${c.answer}`, structuredClone(c.citations)),
      ...(c.explanation ? [block(`${c.id}-ex`, 'explanation', 'Cards', `Agent explanation: ${c.explanation}`)] : []),
    ]);
  }
  return part.questions.flatMap((q) => {
    const text = q.type === 'choice' || q.type === 'multi'
      ? [q.question, ...q.answers.map((a) => `- [x] ${a}`)].join('\n')
      : `${q.question}::${q.answers[0] ?? ''}`;
    const wrong = q.options.filter((o) => !isRightOption(q, o)).map((o) => o.text);
    return [
      block(q.id, 'from_source', 'Questions', text, structuredClone(q.citations)),
      ...(wrong.length ? [block(`${q.id}-w`, 'explanation', 'Questions', ['Made up by the agent:', ...wrong.map((x) => `- [ ] ${x}`)].join('\n'))] : []),
      ...(q.explanation ? [block(`${q.id}-ex`, 'explanation', 'Questions', `Agent explanation: ${q.explanation}`)] : []),
    ];
  });
}

function savedTestQuestions(w: FakeWorld, testPage: KbPage): Array<KbStudyQuestion> {
  const savedBlock = w.chats.flatMap((c) => c.messages.flatMap((m) => partsOf(m)))
    .find((p): p is KbStudyPart => p.type === 'study' && (p).kind === 'test' && (p).save.page_id === testPage.id);
  if (savedBlock) {
    return structuredClone(savedBlock.questions).map((q) => normalizeQuestion({ ...q, response: null }));
  }
  return testPage.blocks.filter((b) => b.kind === 'from_source').map((b) => {
    const basis = b.citations.length > 0 ? 'source' as const : 'agent' as const;
    const wrongBlock = testPage.blocks.find((x) => x.id === `${b.id}-w`);
    const wrong = wrongBlock
      ? wrongBlock.text.split('\n').filter((l) => l.startsWith('- [ ] ')).map((l) => l.slice(6).trim())
      : [];
    const exBlock = testPage.blocks.find((x) => x.id === `${b.id}-ex`);
    const explanation = exBlock ? exBlock.text.replace(/^Agent explanation:\s*/, '') : null;
    if (b.text.includes('\n- [x] ')) {
      const lines = b.text.split('\n');
      const [question = ''] = lines;
      const answers = lines.slice(1).filter((l) => l.startsWith('- [x] ')).map((l) => l.slice(6).trim());
      const options = [
        ...wrong.slice(0, 1).map((text, n) => ({ id: `w${n}`, text, origin: 'agent' as const, right: false })),
        ...answers.map((text, n) => ({ id: `r${n}`, text, origin: basis, right: true })),
        ...wrong.slice(1).map((text, n) => ({ id: `w${n + 1}`, text, origin: 'agent' as const, right: false })),
      ];
      return normalizeQuestion({
        id: b.id, type: answers.length > 1 ? 'multi' : 'choice', question, basis, options, answers,
        citations: structuredClone(b.citations), explanation, response: null,
      });
    }
    const [question = '', answer = ''] = b.text.split('::');
    return normalizeQuestion({
      id: b.id, type: 'short', question, basis, options: [], answers: [answer],
      citations: structuredClone(b.citations), explanation, response: null,
    });
  });
}

const normalized = (t: string) => t.trim().toLowerCase().replace(/[.!?]+$/, '');

/** W-2: an agent's web search waits for the user; «Allow in this chat» is kept per chat, like the backend. */
function findWebSearch(w: FakeWorld, id: string): FakeWaiting<KbWebSearchPart> {
  for (const chat of w.chats) {
    for (const message of chat.messages) {
      const part = partsOf(message).find((p) => p.type === 'web_search' && p.id === id);
      if (part?.type === 'web_search') {
        return { chat, message, part };
      }
    }
  }
  return fail(404, 'Web search not found.');
}

const webGrant = (w: FakeWorld, chatId: string) => {
  if (!w.chats.some((c) => c.id === chatId)) {
    fail(404, 'Chat not found.');
  }
  const at = w.webGrants?.[chatId] ?? null;
  return { allowed: at !== null, granted_at: at };
};

const WEB_ROUTES: FakeRoutes = {
  'POST /kb/web-searches/{search_id}/decide': [200, (w, { path, body }) => {
    const found = findWebSearch(w, path.search_id);
    if (found.part.status !== 'pending') {
      fail(409, 'This request was already answered.');
    }
    found.part.status = body.decision === 'deny' ? 'denied' : 'allowed';
    found.part.execution = null; // A permission response does not run or finish a search.
    if (body.decision === 'allow_chat') {
      (w.webGrants ??= {})[found.chat.id] = new Date().toISOString();
    }
    updated(w, found);
    return structuredClone(found.part);
  }],
  'GET /kb/chats/{chat_id}/context-parts': [200, (w, { path }) => {
    const chat = findChat(w, path.chat_id);
    return { parts: structuredClone(w.contextParts?.[chat.id] ?? []) };
  }],
  'GET /kb/chats/{chat_id}/web-search': [200, (w, { path }) => webGrant(w, path.chat_id)],
  'DELETE /kb/chats/{chat_id}/web-search': [200, (w, { path }) => {
    webGrant(w, path.chat_id);
    if (w.webGrants) {
      delete w.webGrants[path.chat_id];
    }
    return webGrant(w, path.chat_id);
  }],
};

function deckPreview(w: FakeWorld, request: KbDeckRequest): KbDeckPreview {
  const { count, kind, sources } = request;
  if (!sources.length || sources.length > 60 || (count !== null && (!Number.isInteger(count) || count < 1 || count > 60))) {
    fail(422, 'Choose a source and a card count between 1 and 60, or automatic.');
  }
  const cards: KbDeckPreview['cards'] = [];
  let title = request.title?.trim();
  const test = w.chats.flatMap((c) => c.messages.flatMap(partsOf))
    .find((p) => p.type === 'study' && p.kind === 'test' && p.id === sources[0]);
  if (test?.type === 'study' && sources.length === 1) {
    if (!test.result || kind !== 'qa') { return fail(422, 'Finish the test first.'); }
    for (const row of test.result.rows) {
      if (row.status ? row.status === 'got' : row.score === 1) { continue; }
      const q = test.questions.find((item) => item.id === row.id);
      if (q) { cards.push({ source: test.id, front: q.question, back: q.answers.join(', '), kind: 'qa' }); }
    }
    if (!cards.length) { return fail(422, 'No missed questions in the finished attempt.'); }
    return { cards: cards.slice(0, count ?? 60), title: title || test.title };
  }
  for (const id of new Set(sources)) {
    const page = w.pages.find((p) => p.id === id && p.kind !== 'deck' && p.kind !== 'test');
    const material = w.materials.find((m) => m.id === id);
    const selected = page ?? material ?? fail(404, 'A selected source is no longer in the library.');
    title ||= selected.title;
    for (const row of page?.blocks ?? material?.fragments ?? []) {
      const text = row.text.trim();
      const term = text.match(/[\p{L}\d]+/u)?.[0];
      if (!term || cards.length >= (count ?? 60)) { continue; }
      const style = kind === 'mix' ? (cards.length % 2 ? 'cloze' : 'qa') : kind;
      const front = style === 'cloze' ? text.replace(term, '____') : 'Which term completes “' + text.replace(term, '…') + '”?';
      cards.push({ front, back: term, source: id, kind: style });
    }
  }
  if (!cards.length || !title) { return fail(422, 'Choose a source with readable text.'); }
  let suffix = 1;
  let candidate = title;
  while (w.pages.some((p) => p.kind === 'deck' && p.title === candidate)) { candidate = title + ' (' + ++suffix + ')'; }
  return { title: candidate, cards };
}

// A limited review is a fresh pass. Opening a saved deck may resume only a regular pass.
const shortPasses = new WeakSet<KbStudyPart>();

function openSavedStudy(w: FakeWorld, ids: Array<string>, mode: KbStudyPart['mode'],
  options: { review?: boolean; limit?: number | null; cardIds?: Array<string> | null }) {
  const pageId = ids.length === 1 ? ids[0] ?? null : null;
  const testPage = w.pages.find(p => p.id === pageId && p.kind === 'test');
  const deck = pageId ? w.decks?.[pageId] : undefined;
  if (!testPage && !deck && pageId) { return fail(404, 'Deck or test not found.'); }
  // Blocks live in SKAZ's own hidden thread and never in the open chat.
  let chat = w.chats.find(c => c.id === WIKI_STUDY_CHAT);
  if (!chat) {
    chat = {
      id: WIKI_STUDY_CHAT, title: 'Studied from the wiki', pinned: false, engine: 'codex', model: null, effort: null,
      created_at: clock(w), updated_at: clock(w), last_preview: '', recording_material_id: null, folder_ids: [], state: 'idle', unread: false,
      messages: [], cursor: 0,
    };
    w.chats.push(chat);
    w.chatEvents[chat.id] = [];
  }
  for (const other of w.chats.flatMap(c => c.messages.flatMap(m => partsOf(m).filter(p => p.type === 'study')))) {
    other.place = 'chat';
  }
  if (!options.review) {
    const again = chat.messages.flatMap(m => partsOf(m)).reverse()
      .find(p => p.type === 'study' && p.save.page_id === pageId && p.origin === 'show');
    if (again?.type === 'study' && (testPage || (again.mode === mode && !options.cardIds
      && !shortPasses.has(again) && again.position < again.total))) {
      again.place = 'panel';
      return { chat_id: chat.id, study: structuredClone(normalizeStudyPart(again)) };
    }
  }
  const id = `st-${++w.seq}`;
  const messageId = `${chat.id}-s${w.seq}`;
  const title = testPage?.title ?? deck?.title ?? `${ids.length} decks`;
  const questions = testPage ? savedTestQuestions(w, testPage) : [];
  const picked = testPage ? { cards: [], held_back: 0 } : studyPick(w, ids, mode, options.cardIds);
  const cards = structuredClone(picked.cards.slice(0, options.limit ?? undefined));
  const groups = { new: 0, learning: 0, known: 0, hard: 0 };
  for (const card of cards) {
    groups[card.group]++;
    card.graded = null;
  }
  const part = normalizeStudyPart({
    type: 'study', id, kind: testPage ? 'test' : 'deck', title, engine: chat.engine, origin: 'show',
    mode: testPage ? 'all' : mode, place: 'panel', position: 0, side: 'question',
    total: cards.length + questions.length, cards, questions, groups, held_back: picked.held_back,
    save: { status: 'saved', path: `Study/${testPage ? 'Tests' : 'Decks'}/${title}.md`, page_id: pageId },
    result: null, chat_id: chat.id, message_id: messageId, unclear: [...cards, ...questions].filter(q => q.unclear).length,
  });
  if (options.limit !== undefined && options.limit !== null) { shortPasses.add(part); }
  const message = chatMessage(messageId, (chat.messages.at(-1)?.seq ?? 0) + 1, 'system', clock(w), [part]);
  chat.messages.push(message);
  pushEvent(w, chat.id, { type: 'message', message_id: message.id, message: structuredClone(message) });
  return { chat_id: chat.id, study: structuredClone(part) };
}

const studySettings = (w: FakeWorld): KbStudySettings => ({
  new_per_day: w.studyNewPerDay ?? 20, exam_date: w.studyExamDate ?? null, agent: w.studyAgent ?? null,
});

const STUDY_ROUTES: FakeRoutes = {
  'POST /kb/study/decks/preview': [200, (w, { body }) => deckPreview(w, body)],
  'POST /kb/study/decks': [202, (w, { body }) => {
    const preview = deckPreview(w, body);
    const id = 'pg-' + ++w.seq;
    const cards = preview.cards.map((c): KbStudyCard => ({
      id: 'c-' + ++w.seq, page_id: id, question: c.front, answer: c.back, basis: 'source', citations: [], explanation: null,
      group: 'new', state: 'new', suspended: false, marked_hard: false, graded: null, due: null,
      intervals: { again: '1m', hard: '5m', good: '10m', easy: '1d' },
    }));
    w.pages.push({ id, title: preview.title, kind: 'deck', folders: [], aliases: [], sources: body.sources, language: 'en',
      original: null, blocks: cards.map((c) => block(c.id, 'from_source', 'Cards', c.question + '::' + c.answer)),
      related: [], mentioned_in: [], folder_names: [], updated_at: clock(w), is_analysis_source_forbidden: false });
    (w.decks ??= {})[id] = { page_id: id, title: preview.title, cards, due: 0,
      groups: { new: cards.length, learning: 0, known: 0, hard: 0 } };
    const job = newJob(w, 'deck', null, 'done', 'Done');
    job.progress.blocks_written = cards.length;
    return job;
  }],
  'GET /kb/study/settings': [200, studySettings],
  'PATCH /kb/study/settings': [200, (w, { body }) => {
    const perDay = body.new_per_day;
    if (perDay != null && (!Number.isInteger(perDay) || perDay < 0 || perDay > 9999)) {
      fail(422, 'New cards per day is a number from 0 to 9999.');
    }
    const exam = body.exam_date;
    if (exam !== undefined) {
      if (exam !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(exam) || !Number.isFinite(Date.parse(exam))
        || new Date(exam).toISOString().slice(0, 10) !== exam)) {
        fail(422, 'Choose a valid exam date.');
      }
      w.studyExamDate = exam;
    }
    if (perDay != null) { w.studyNewPerDay = perDay; }
    if (body.agent !== undefined) { w.studyAgent = body.agent; }
    return studySettings(w);
  }],
  'GET /kb/study/overview': [200, studyOverview],
  'POST /kb/study/review': [200, (w, { body }) => {
    const limit = body.limit;
    if (limit !== undefined && limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
      fail(422, 'Choose between 1 and 500 cards.');
    }
    const ids = body.page_ids ? [...new Set(body.page_ids)] : activeDecks(w).map(d => d.page_id);
    if (!ids.length || ids.some(id => !w.decks?.[id])) { return fail(404, 'Deck not found.'); }
    return openSavedStudy(w, ids, body.mode ?? 'due', { limit, review: true });
  }],
  'GET /kb/study/decks/{page_id}': [200, (w, { path }) => deckView(w, path.page_id)],
  'POST /kb/study/decks/{page_id}/marks': [200, (w, { path, body }) => {
    markCards(w, studyCardsOf(w, path.page_id), body.item_ids, body.mark);
    return deckView(w, path.page_id);
  }],
  'POST /kb/study/decks/{page_id}/study': [200, (w, { path, body }) =>
    openSavedStudy(w, [path.page_id], body.mode ?? 'due', { cardIds: body.card_ids })],
  'GET /kb/study/{block_id}': [200, (w, { path }) => structuredClone(findStudy(w, path.block_id).part)],
  'PATCH /kb/study/{block_id}': [200, (w, { path, body }) => {
    const found = findStudy(w, path.block_id);
    const { part } = found;
    if (body.place && body.place !== part.place) {
      if (body.place !== 'chat') {
        // A-4: one block beside the chat or in a window; the one there goes back to the chat.
        for (const chat of w.chats) {
          for (const message of chat.messages) {
            for (const p of partsOf(message)) {
              if (p.type === 'study' && p.id !== part.id && (p).place !== 'chat') {
                (p).place = 'chat';
                studyChanged(w, { chat, message, part: p });
              }
            }
          }
        }
      }
      part.place = body.place;
    }
    const total = part.kind === 'deck' ? part.cards.length : part.questions.length;
    if (typeof body.position === 'number') { part.position = Math.max(0, Math.min(body.position, total)); part.side = 'question'; }
    if (body.side) {
      part.side = body.side;
    }
    return studyChanged(w, found);
  }],
  'POST /kb/study/{block_id}/grade': [200, (w, { path, body }) => {
    const found = findStudy(w, path.block_id);
    const i = found.part.cards.findIndex((c) => c.id === body.item_id);
    const card = found.part.cards[i];
    if (!card) { return fail(404, 'This card is not in the block.'); }
    recordStudyGrade(w, card, found.part.mode, body.grade);
    finishRatedCard(found.part, card.id, body.grade === 'again');
    return studyChanged(w, found);
  }],
  'POST /kb/study/{block_id}/mark': [200, (w, { path, body }) => {
    const found = findStudy(w, path.block_id);
    markCards(w, found.part.cards, body.item_ids, body.mark);
    if (body.mark === 'unclear' || body.mark === 'clear') {
      for (const q of found.part.questions) {
        if (body.item_ids.includes(q.id)) { q.unclear = body.mark === 'unclear';
      } }
    }
    return studyChanged(w, found);
  }],
  'POST /kb/study/{block_id}/answer': [200, (w, { path, body }) => {
    const found = findStudy(w, path.block_id);
    const q = found.part.questions.find((x) => x.id === body.item_id) ?? fail(404, 'This question is not in the test.');
    normalizeQuestion(q);
    if (q.type === 'choice' || q.type === 'multi') {
      const picked = [...new Set(body.choices ?? [])];
      if (!picked.length || picked.some((id) => !q.options.some((o) => o.id === id))) {
        fail(409, 'Choose one of the options.');
      }
      if (q.type === 'choice' && picked.length !== 1) {
        fail(409, 'Choose one option.');
      }
      const right = q.options.filter((o) => isRightOption(q, o)).map((o) => o.id).sort();
      const ok = JSON.stringify([...picked].sort()) === JSON.stringify(right);
      q.response = { choices: picked, text: null, checked: true, score: ok ? 1 : 0, verdict: null, missing: null, comment: null, checking: false, error: null };
    } else {
      const text = (body.text ?? '').trim();
      if (!text) {
        fail(409, 'Write an answer first.');
      }
      const ok = q.type === 'short' && q.answers.some((a) => normalized(a) === normalized(text));
      q.response = { choices: [], text, checked: q.type === 'short', score: q.type === 'short' ? (ok ? 1 : 0) : null,
        verdict: null, missing: null, comment: null, checking: false, error: null };
    }
    return studyChanged(w, found);
  }],
  'POST /kb/study/{block_id}/check-open': [200, (w, { path, body }) => {
    const found = findStudy(w, path.block_id);
    const q = found.part.questions.find((x) => x.id === body.item_id) ?? fail(404, 'This question is not in the test.');
    if (q.type !== 'open') {
      fail(409, 'Only open answers are checked by the agent.');
    }
    const text = (body.text ?? '').trim();
    if (!text) {
      fail(409, 'Write an answer first.');
    }
    q.response = { choices: [], text, checked: false, score: null, verdict: null, missing: null, comment: null, checking: true, error: null };
    const answered = studyChanged(w, found);
    if (!w.judge) {
      // P3-a: the review arrives later, as an update of the block (key ideas, model answer…).
      const review = structuredClone(w.review ?? defaultReview(q));
      q.response = { choices: [], text, checked: true, ...scoreOf(review), missing: null, comment: null,
        checked_by: null, checking: false, error: null, review };
      studyChanged(w, found);
      return answered;
    }
    const judge = w.judge;
    if (!judge.hold) {
      // The verdict arrives later, as an update of the block: the request never waits for it.
      q.response = { choices: [], text, checked: true, score: { right: 1, partly: 0.5, wrong: 0 }[judge.verdict], verdict: judge.verdict,
        missing: judge.missing || null, comment: judge.comment || null, checked_by: judge.checked_by ?? null, checking: false, error: null };
      studyChanged(w, found);
    }
    return answered;
  }],
  'POST /kb/study/{block_id}/finish': [200, (w, { path }) => {
    const found = findStudy(w, path.block_id);
    const rows = found.part.questions.map((q) => ({ id: q.id, score: q.response?.score ?? null, status: q.response?.status ?? null }));
    found.part.result = {
      correct: rows.reduce((n, r) => n + (r.score ?? 0), 0), total: rows.length,
      mistakes: rows.filter((r) => (r.status ? r.status !== 'got' : (r.score ?? 0) < 1)).length,
      partly: rows.filter((r) => r.status === 'almost' || (!r.status && r.score === 0.5)).length, rows,
    };
    return studyChanged(w, found);
  }],
  'POST /kb/study/{block_id}/retake': [200, (w, { path, body }) => {
    const found = findStudy(w, path.block_id);
    const { part } = found;
    if (body.mistakes_only) {
      const wrong = part.questions.filter((q) => (q.response?.score ?? 0) < 1);
      if (!wrong.length) {
        fail(409, 'No mistakes to retake.');
      }
      part.questions = wrong;
    }
    for (const q of part.questions) {
      q.response = null;
    }
    part.result = null;
    part.position = 0;
    return studyChanged(w, found);
  }],
  'POST /kb/study/{block_id}/save': [200, (w, { path, body }) => {
    const found = findStudy(w, path.block_id);
    const { part } = found;
    if (part.origin !== 'agent') {
      fail(409, 'This block shows saved pages already.');
    }
    if (part.save.status === 'saved') {
      fail(409, 'Already saved to the wiki.');
    }
    if (body.decision === 'deny') { part.save.status = 'denied'; return studyChanged(w, found); }
    normalizeStudyPart(part);
    const pageId = `p-${part.kind}-${++w.seq}`;
    for (const c of part.cards) {
      c.page_id = pageId;
    }
    const blocks = studySavedBlocks(part);
    const sources = [...new Set(blocks.flatMap((b) => b.citations.map((c) => c.material_id)))];
    const folders = [...new Set(sources.flatMap((id) => {
      const folderId = w.materials.find((m) => m.id === id)?.folder_id;
      return folderId ? [folderId] : [];
    }))];
    const folderNames = folders.map((id) => folderName(w, id));
    w.pages.push({
      id: pageId, kind: part.kind, title: part.title, original: null, aliases: [], folders, sources, language: 'en', blocks,
      related: [], mentioned_in: [], folder_names: folderNames, updated_at: clock(w), is_analysis_source_forbidden: false,
    });
    part.save = { status: 'saved', path: part.save.path, page_id: pageId };
    if (part.kind === 'deck') {
      (w.decks ??= {})[pageId] = {
        page_id: pageId, title: part.title, cards: structuredClone(part.cards), groups: part.groups, due: 0,
        unclear: part.cards.filter((c) => c.unclear).length,
      };
    }
    return studyChanged(w, found);
  }],
  // U3: like the backend — the page file name drops characters a file can't hold; a saved block's page follows.
  'POST /kb/study/{block_id}/rename': [200, (w, { path, body }) => {
    const found = findStudy(w, path.block_id);
    const { part } = found;
    if (part.origin !== 'agent') {
      fail(409, 'Rename this deck from its wiki page.');
    }
    const title = body.title.trim();
    if (!title) {
      fail(422, 'The name is empty. Choose another name.');
    }
    const fileName = title.replaceAll(/[/\\:*?"<>|#^[\]]/g, ' ').split(/\s+/).filter(Boolean).join(' ');
    const dir = part.kind === 'deck' ? 'Study/Decks' : 'Study/Tests';
    if (part.save.status === 'saved') {
      part.title = fileName;
      const page = w.pages.find((p) => p.id === part.save.page_id);
      if (page) {
        page.title = fileName;
      }
    } else {
      part.title = title;
    }
    part.save = { ...part.save, path: `${dir}/${fileName}.md` };
    return studyChanged(w, found);
  }],
};

const MATERIAL_GROUPS = new Map<string, ReadonlyArray<KbMaterial['kind']>>([
  ['documents', ['pdf', 'book', 'docx']], ['recordings', ['audio', 'video', 'video_link', 'recording']],
  ['images', ['image']], ['links', ['web']], ['text', ['text']],
]);

function scopedMaterials(w: FakeWorld, query: { folder_id?: string | null; group?: string | null; kind?: string | null }) {
  const group = query.group ? MATERIAL_GROUPS.get(query.group) : undefined;
  return w.materials.filter((m) => (!query.folder_id || m.folder_id === query.folder_id) && (!query.kind || m.kind === query.kind) && (!group || group.includes(m.kind)));
}

// ---- The typed route table ------------------------------------------------------------------

type Spec<R extends KbRoute> = KbEndpoints[R];
interface Call<R extends KbRoute> {
  path: Spec<R>['path'];
  query: Partial<Spec<R>['query']>;
  body: Spec<R>['body'];
}
type Handler<R extends KbRoute> = (world: FakeWorld, call: Call<R>) => Spec<R>['response'];
/** [success status, handler]: the status literal is checked against the generated route. */
type Entry<R extends KbRoute> = readonly [Spec<R>['status'], Handler<R>];
export type FakeRoutes = { [R in KbRoute]?: Entry<R> };

const folderNameKey = (name: string) => name.normalize('NFC').toLocaleLowerCase();
const folderRank = (f: KbFolder) => f.id === 'fld-inbox' ? 0 : f.id === 'fld-explore' ? 1 : f.system ? 2 : 3;
const compareText = (a: string, b: string) => a < b ? -1 : Number(a > b);

const ROUTES: FakeRoutes = {
  // -- 0.4.0 reads a material and a wiki page make on open (F5): the document world has nothing to show --
  'GET /kb/materials/{material_id}/repeats': [200, (_w, { path }) => ({
    material_id: path.material_id, status: 'not_checked', percent: null, repeated: 0, total: 0,
    from_materials: [], paragraphs: [], checked_at: null,
  })],
  'GET /kb/materials/{material_id}/freshness': [200, () => ({ marks: [], last_link_check: null })],
  'GET /kb/wiki/pages/{page_id}/freshness': [200, () => ({ marks: [], last_link_check: null })],
  'GET /kb/materials/{material_id}/read-mark': [200, (_w, { path }) => ({
    material_id: path.material_id, finding_id: null, value: null, updated_at: null,
  })],
  // EX3 S2: opening a material is recorded; nothing from Explore sits unused in this world.
  'POST /kb/materials/{material_id}/opened': [200, () => ({ ok: true })],
  'GET /kb/materials-activity/explore-unused': [200, () => ({ material_ids: [] })],
  // -- library, folders --
  'GET /kb/library': [200, (w) => w.library],
  'POST /kb/library': [200, (w, { body }) => {
    const root = body.path ? `${body.path}/SKAZ` : w.library.suggested_root;
    w.library = { ...w.library, state: 'ready', root, library_id: w.library.library_id ?? 'lib-new', reason: null };
    if (!w.folders.some((f) => f.system)) {
      w.folders.push({ id: 'inbox', name: 'Inbox', system: true, material_count: 0, created_at: stamp(w) });
    }
    return w.library;
  }],
  'POST /kb/library/retry': [200, (w) => w.library],
  'GET /kb/folders/totals': [200, (w) => ({ folders: w.folders.length, materials: w.materials.length })],
  'GET /kb/folders': [200, (w, { query }) => {
    return w.folders.filter((f) => (!query.id || f.id === query.id) && (!query.user_only || !f.system)
      && (!query.q || f.name.toLowerCase().includes(String(query.q).toLowerCase()))
      && (!query.after_id || (folderRank(f) - Number(query.after_rank) || compareText(f.name.toLowerCase(), String(query.after_key).toLowerCase()) || compareText(f.id, String(query.after_id))) > 0))
      .sort((a, b) => folderRank(a) - folderRank(b) || compareText(a.name.toLowerCase(), b.name.toLowerCase()) || compareText(a.id, b.id))
      .slice(0, Number(query.limit ?? w.folders.length)).map((f) => ({ ...f, material_count: w.materials.filter((m) => m.folder_id === f.id).length }));
  }],
  'POST /kb/folders': [201, (w, { body }) => {
    const name = String(body.name ?? '').trim();
    if (!name) {
      fail(422, 'Enter a name.');
    }
    if (w.folders.some((f) => folderNameKey(f.name) === folderNameKey(name))) {
      fail(409, 'An item with this name already exists. Choose another name.');
    }
    const folder: KbFolder = { id: `f${++w.seq}`, name, system: false, material_count: 0, created_at: stamp(w) };
    w.folders.push(folder);
    return folder;
  }],
  'PATCH /kb/folders/{folder_id}': [200, (w, { path, body }) => {
    const folder = w.folders.find((f) => f.id === path.folder_id) ?? fail(404, 'Folder not found.');
    const name = String(body.name ?? '').trim();
    if (folder.system) {
      fail(409, 'Inbox can’t be renamed.');
    }
    if (w.folders.some((f) => f.id !== folder.id && folderNameKey(f.name) === folderNameKey(name))) {
      fail(409, 'An item with this name already exists. Choose another name.');
    }
    folder.name = name;
    return folder;
  }],
  'DELETE /kb/folders/{folder_id}': [204, (w, { path }) => {
    const folder = w.folders.find((f) => f.id === path.folder_id) ?? fail(404, 'Folder not found.');
    if (folder.system) {
      fail(409, 'Inbox can’t be deleted.');
    }
    if (w.materials.some((m) => m.folder_id === folder.id)) {
      fail(409, 'This folder still has materials. Move or delete them first.');
    }
    w.folders = w.folders.filter((f) => f.id !== folder.id);
  }],

  // -- materials --
  'POST /kb/materials/by-publication': [200, (w, { body }) => {
    const records = scopedMaterials(w, body).map(m => {
      const year = w.publicationYears?.[m.id] ?? null;
      return {
        material_id: m.id, title: m.title, kind: m.kind, wiki_pages: w.pages.filter(p => p.sources.includes(m.id)).length,
        publication: { year, date: null, precision: year ? 'year' as const : 'unknown' as const,
          origin: year ? 'page' as const : 'unknown' as const, evidence_url: null },
        read_mark: null, repeat_status: 'not_checked' as const, repeated_percent: null,
        repeats_source_titles: [], freshness_mark_ids: [],
      };
    });
    const missing = records.filter(m => m.publication.year === null);
    const from = body.dates.from_date, to = body.dates.to_date;
    const dated = records.filter(({ publication: { year } }) => year !== null &&
      (!from || year + '-01-01' >= from) && (!to || year + '-12-31' <= to))
      .sort((a,b) => (b.publication.year ?? 0) - (a.publication.year ?? 0));
    const offset = Number(body.cursor ?? 0), end = offset + (body.limit ?? 50);
    return { materials: dated.slice(offset, end), unknown_count: missing.length,
      unknown_date: body.dates.unknown === 'separate' ? missing.slice(0, 200) : [],
      next_cursor: end < dated.length ? String(end) : null };
  }],
  'POST /kb/materials/publication-index': [200, () => ({ checked: 0, next_id: null })],
  'GET /kb/materials/publication-counts': [200, (w, { query }) => {
    const result = { known: 0, unknown: 0 };
    for (const m of scopedMaterials(w, query)) {
      const year = w.publicationYears?.[m.id];
      if (year === undefined) { result.unknown++; }
      else if (year >= Number(query.year_from) && year <= Number(query.year_to)) { result.known++; }
    }
    return result;
  }],
  'GET /kb/materials': [200, (w, { query }) => {
    let matches = scopedMaterials(w, query).filter((m) => {
      const year = w.publicationYears?.[m.id];
      return !query.date_section || (query.date_section === 'unknown' ? year === undefined : year !== undefined && year >= Number(query.year_from) && year <= Number(query.year_to));
    });
    if (query.limit !== undefined) {
      const key = (m: KbMaterial) => query.order === 'name' ? m.title.toLowerCase() : m.created_at;
      const direction = query.order === 'name' || query.order === 'oldest' ? 1 : -1;
      const cmp = (m: KbMaterial, value: string, id: string) => direction * (compareText(key(m), value) || compareText(m.id, id));
      const after = String(query.after_key);
      matches = matches.filter((m) => !query.after_id || cmp(m, query.order === 'name' ? after.toLowerCase() : after, String(query.after_id)) > 0)
        .sort((a, b) => cmp(a, key(b), b.id)).slice(0, Number(query.limit));
    }
    return matches.map((m) => summaryOf(w, m));
  }],
  'GET /kb/materials/{material_id}': [200, (w, { path }) => materialView(w, findMaterial(w, path.material_id))],
  'GET /kb/materials/{material_id}/display': [200, (w, { path }) => {
    const material = findMaterial(w, path.material_id);
    return w.displays?.[material.id] ?? { format: 'text', content: '', page_count: w.paperPages?.[material.id]?.length };
  }],
  'GET /kb/materials/{material_id}/pages/{page}': [200, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    const page = w.paperPages?.[m.id]?.find((p) => p.page === Number(path.page));
    return page ?? fail(404, 'No page image available.');
  }],
  'GET /kb/materials/{material_id}/figures': [200, (w, { path }) => ({
    figures: w.figures?.[findMaterial(w, path.material_id).id] ?? [],
  })],
  'POST /kb/materials/{material_id}/figures/{figure_id}/read': [200, (w, { path }) =>
    w.figures?.[findMaterial(w, path.material_id).id]?.find((item) => item.id === path.figure_id)
      ?? fail(404, 'Figure not found.')],
  'GET /kb/materials/{material_id}/text-regions': [200, (w, { path, query }) => {
    const m = findMaterial(w, path.material_id);
    const data = w.textRegions?.[m.id] ?? { engine: 'pdf', regions: [] };
    return { ...data, regions: data.regions.filter((region) => !query?.page || query.page === region.page) };
  }],
  'GET /kb/materials/{material_id}/slides': [200, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    return w.presentations?.[m.id] ?? fail(404, 'This material is not a presentation.');
  }],
  'GET /kb/materials/{material_id}/annotations': [200, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    return { annotations: (w.annotations ?? []).filter((a) => a.material_id === m.id) };
  }],
  'POST /kb/materials/{material_id}/annotations': [201, (w, { path, body }) => {
    const m = findMaterial(w, path.material_id);
    const { fragment_id, start, end, quote, page } = body.anchor;
    const f = m.fragments.find((v) => v.id === fragment_id && v.page === page);
    if (!f || start < 0 || end > Array.from(f.text).length || !quote || Array.from(f.text).slice(start, end).join('') !== quote) {
      return fail(422, 'Select words inside a single passage.');
    }
    const now = clock(w);
    const mark = { ...body, id: 'ann-' + ++w.seq, material_id: m.id, created_at: now, updated_at: now, comment: body.comment ?? null };
    (w.annotations ??= []).push(mark);
    return mark;
  }],
  'PATCH /kb/materials/{material_id}/annotations/{annotation_id}': [200, (w, { path, body }) => {
    const mark = w.annotations?.find((a) => a.id === path.annotation_id && a.material_id === path.material_id);
    if (!mark) { return fail(404, 'Annotation not found.'); }
    return { ...Object.assign(mark, body, { updated_at: clock(w) }) };
  }],
  'DELETE /kb/materials/{material_id}/annotations/{annotation_id}': [200, (w, { path }) => {
    const rows = w.annotations ?? [];
    const i = rows.findIndex((a) => a.id === path.annotation_id && a.material_id === path.material_id);
    return i < 0 ? fail(404, 'Annotation not found.') : rows.splice(i, 1)[0] ?? fail(404, 'Annotation not found.');
  }],
  'GET /kb/materials/{material_id}/bookmarks': [200, (w, { path }) => {
    const material = findMaterial(w, path.material_id);
    return { bookmarks: (w.bookmarks ?? []).filter((b) => b.material_id === material.id) };
  }],
  'POST /kb/materials/{material_id}/bookmarks': [201, (w, { path, body }) => {
    const m = findMaterial(w, path.material_id);
    if (body.fragment_id === null
      ? !body.page || (!m.fragments.some((f) => f.page === body.page) && !m.unreadable_pages?.includes(body.page))
      : !m.fragments.some((f) => f.id === body.fragment_id && (body.page === null || f.page === body.page))) {
      return fail(422, 'Choose a page or a passage to bookmark.');
    }
    const rows = w.bookmarks ??= [];
    const saved = rows.find((b) => b.material_id === m.id && b.page === body.page && b.fragment_id === body.fragment_id);
    if (saved) { return saved; }
    const mark = { ...body, id: 'bm-' + ++w.seq, material_id: m.id, created_at: clock(w) };
    rows.push(mark);
    return mark;
  }],
  'DELETE /kb/materials/{material_id}/bookmarks/{bookmark_id}': [200, (w, { path }) => {
    const rows = w.bookmarks ?? [];
    const i = rows.findIndex((b) => b.material_id === path.material_id && b.id === path.bookmark_id);
    return i < 0 ? fail(404, 'Bookmark not found.') : rows.splice(i, 1)[0] ?? fail(404, 'Bookmark not found.');
  }],
  'GET /kb/materials/{material_id}/clips': [200, (w, { path }) => ({
    clips: w.clips?.[findMaterial(w, path.material_id).id] ?? [],
  })],
  'POST /kb/materials/{material_id}/clips': [201, (w, { path, body }) => {
    const material = findMaterial(w, path.material_id);
    const { target } = body;
    if (!body.title.trim() || (target.kind === 'moment' && (target.start_ms < 0 || target.end_ms <= target.start_ms))) {
      return fail(422, 'Check the title and range.');
    }
    if (target.kind === 'area') {
      const { x, y, w: width, h } = target.rect;
      if (x < 0 || y < 0 || width <= 0 || h <= 0 || x + width > 1 || y + h > 1) { return fail(422, 'Invalid area.'); }
    }
    const text = target.kind === 'moment' ? material.fragments.filter((line) => line.start_ms !== null
      && line.start_ms < target.end_ms && (line.end_ms ?? line.start_ms + 1) > target.start_ms)
      .map((line) => line.text).join(' ') : null;
    const clip = {
      id: 'clip-' + ++w.seq, material_id: material.id, target, title: body.title, note: body.note ?? null,
      text: text || null, still_frame_id: null, created_at: new Date().toISOString(),
    };
    ((w.clips ??= {})[material.id] ??= []).push(clip);
    return clip;
  }],
  'PATCH /kb/materials/{material_id}/clips/{clip_id}': [200, (w, { path, body }) => {
    const item = w.clips?.[findMaterial(w, path.material_id).id]?.find((c) => c.id === path.clip_id);
    if (!item) { return fail(404, 'Saved fragment not found.'); }
    if (body.title !== undefined && !body.title.trim()) { return fail(422, 'Enter a title.'); }
    return Object.assign(item, body);
  }],
  'DELETE /kb/materials/{material_id}/clips/{clip_id}': [200, (w, { path }) => {
    const items = w.clips?.[findMaterial(w, path.material_id).id] ?? [];
    const index = items.findIndex((c) => c.id === path.clip_id);
    return index < 0 ? fail(404, 'Saved fragment not found.') : items.splice(index, 1)[0] ?? fail(404, 'Saved fragment not found.');
  }],
  'GET /kb/materials/{material_id}/playback': [200, (w, { path }) => {
    const material = findMaterial(w, path.material_id);
    return w.playback?.[material.id] ?? {
      kind: 'none', url: null, path: null, file_state: null, duration_ms: null, stills: 'not_allowed', chapters: [],
    };
  }],
  'PUT /kb/materials/{material_id}/file': [200, (w, { path, body }) => {
    const material = findMaterial(w, path.material_id);
    const file = w.playback?.[material.id];
    if (!file || file.kind !== 'file' || !body.path) { return fail(422, 'Choose the original media file.'); }
    file.path = body.path;
    file.file_state = 'found';
    file.url = 'skaz-media://library/' + material.id;
    return file;
  }],
  'GET /kb/materials/{material_id}/saved-frames': [200, (w, { path }) => {
    const material = findMaterial(w, path.material_id);
    return material.kind === 'video_link' ? (w.savedFrames?.[material.id] ?? []).map(({ meta }) => meta) : [];
  }],
  'GET /kb/materials/{material_id}/saved-frames/{frame_id}': [200, (w, { path }) => {
    const material = findMaterial(w, path.material_id);
    const record = material.kind === 'video_link'
      ? w.savedFrames?.[material.id]?.find(({ meta }) => meta.frame_id === path.frame_id) : undefined;
    return record?.image ?? fail(404, 'Saved frame not found.');
  }],
  'GET /kb/materials/{material_id}/passage': [200, (w, { path, query }) => {
    const seg = Number(query.seg);
    if (!Number.isInteger(seg) || seg < 1 || seg >= 2 ** 63) { fail(422, 'Choose a valid fragment number.'); }
    const m = findMaterial(w, path.material_id);
    const window = m.fragments.filter((fragment) => fragment.seg >= Math.max(1, seg - 2) && fragment.seg <= seg + 2)
      .sort((a, b) => a.seg - b.seg).slice(0, 5);
    if (!window.some((fragment) => fragment.seg === seg)) { fail(404, 'Fragment not found in this material.'); }
    const fragments = structuredClone(window);
    return { material_id: m.id, title: m.title, kind: m.kind, illustrated: m.origin?.display_format === 'document',
      poorly_read: false, fragments };
  }],
  'PATCH /kb/materials/{material_id}': [200, (w, { path, body }) => {
    const m = findMaterial(w, path.material_id);
    if (typeof body.title === 'string') {
      const title = body.title;
      if (w.materials.some((x) => x.id !== m.id && x.folder_id === m.folder_id && x.title.toLowerCase() === title.toLowerCase())) {
        fail(409, 'A material with this name is already in this folder. Choose another name.');
      }
      m.title = title;
    }
    if (typeof body.folder_id === 'string') { m.folder_id = body.folder_id; w.lastFolderId = body.folder_id; }
    return materialView(w, m);
  }],
  'DELETE /kb/materials/{material_id}': [200, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    if (m.status === 'recording') {
      fail(409, 'This recording is still running. Stop it first.');
    }
    w.materials = w.materials.filter((x) => x.id !== m.id);
    return deletePreview(w, m);
  }],
  'GET /kb/materials/{material_id}/delete-preview': [200, (w, { path }) => deletePreview(w, findMaterial(w, path.material_id))],
  'GET /kb/materials/{material_id}/corrections': [200, (w, { path }) => w.corrections.filter((c) => c.material_id === path.material_id)],
  'GET /kb/materials/{material_id}/excluded': [200, (w, { path }) => guardOf(w, findMaterial(w, path.material_id).id)],
  'POST /kb/materials/{material_id}/excluded/{seg}/restore': [200, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    const item = (w.excluded[m.id] ?? []).find((x) => x.seg === path.seg) ?? fail(404, 'This fragment isn’t excluded.');
    item.restored = true;
    return guardOf(w, m.id);
  }],
  'POST /kb/materials/{material_id}/ingest': [202, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    // Like ingest/service.py: a finished material without text has nothing for the wiki.
    if (m.status === 'ready' && m.fragments.length === 0) {
      fail(409, m.kind === 'recording' ? 'No speech was recognised in this recording, so there is nothing to add to the wiki.'
        : 'No speech was recognised in this file, so there is nothing to add to the wiki.');
    }
    const job = newJob(w, 'ingest', m.id, 'running', 'Adding to the wiki');
    job.step = 'checking_recognition';
    m.wiki = materialWiki('processing', { job_id: job.id });
    m.wiki_state = 'processing';
    return job;
  }],
  'POST /kb/materials/{material_id}/note-drafts': [202, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    if (!m.fragments.length) { fail(422, 'No text available.'); }
    const id = 'draft-' + ++w.seq;
    const body = [...m.fragments.map((f) => f.text), ...(w.annotations ?? []).filter((a) => a.material_id === m.id)
      .map((a) => [a.anchor.quote, a.comment].filter(Boolean).join(' — '))].join('\n\n');
    (w.noteDrafts ??= {})[m.id + '/' + id] = { id, state: 'done', draft: { title: m.title, body }, error: null };
    return { id, state: 'running', draft: null, error: null };
  }],
  'GET /kb/materials/{material_id}/note-drafts/{draft_id}': [200, (w, { path }) =>
    w.noteDrafts?.[path.material_id + '/' + path.draft_id] ?? fail(404, 'Draft not found.')],
  'DELETE /kb/materials/{material_id}/note-drafts/{draft_id}': [200, (w, { path }) => {
    const key = path.material_id + '/' + path.draft_id;
    if (!w.noteDrafts?.[key]) { fail(404, 'Draft not found.'); }
    delete w.noteDrafts?.[key];
    return { discarded: true };
  }],
  'POST /kb/wiki/notes': [201, (w, { body }) => {
    if (!body.body.trim() || !body.title.trim() || body.sources.length !== 1) { fail(422, 'Invalid note.'); }
    const m = findMaterial(w, body.sources[0] ?? fail(422, 'A note needs a source.'));
    const note: KbPage = { id: 'pg-' + ++w.seq, title: body.title, kind: 'note', folders: [m.folder_id],
      sources: [m.id], language: 'en', original: null, aliases: [], related: [], mentioned_in: [],
      blocks: body.body.split(/\n\n+/).map((p) => block('n-' + ++w.seq, 'user_note', null, p)),
      folder_names: [m.folder_name], updated_at: clock(w), is_analysis_source_forbidden: false };
    w.pages.push(note);
    return note;
  }],
  'POST /kb/materials/{material_id}/notes': [202, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    if (m.wiki?.state !== 'in_wiki' || m.wiki.note_page_id) {
      fail(409, 'Notes are not available for this material.');
    }
    const job = newJob(w, 'ingest', m.id, 'running', 'Writing notes');
    job.step = 'writing_notes';
    m.wiki = { ...m.wiki, state: 'processing', job_id: job.id };
    m.wiki_state = 'processing';
    return job;
  }],
  'POST /kb/materials/text': [201, (w, { body }) => {
    const text = String(body.text ?? '');
    const title = body.title ?? `Pasted text: ${(text.split('\n')[0] ?? '').slice(0, 40)}`;
    return added(w, newMaterial(w, title, 'text', body.folder_id, 'ready', [text]));
  }],
  'POST /kb/materials/file': [201, (w, { body }) => {
    const name = body.title ?? (body.path.split('/').pop() ?? 'File').replace(/\.[^.]+$/, '');
    return added(w, newMaterial(w, name, 'pdf', body.folder_id, 'ready', ['First page of the document.']));
  }],
  'POST /kb/materials/link': [201, (w, { body }) => {
    const info = classifyFake(body.url);
    const video = info.kind === 'video' && body.mode !== 'text';
    return added(w, newMaterial(w, body.title ?? info.title ?? info.domain, video ? 'video_link' : 'web', body.folder_id, 'processing', []));
  }],
  // W-3: like sources/web_page.py — the whole page, or 422 with the Save-as-PDF advice.
  'POST /kb/materials/web': [201, (w, { body }) => {
    if (/signin/.test(body.url)) {
      fail(422, 'This page asks you to sign in before it shows its text. Save the page as PDF and import it.');
    }
    const info = classifyFake(body.url);
    return structuredClone(newMaterial(w, info.domain, 'web', body.folder_id ?? 'inbox', 'ready', ['The whole page as text.']));
  }],
  'POST /kb/links/classify': [200, (_w, { body }) => classifyFake(body.url)],
  'GET /kb/imports/active': [200, (w) => w.materials.filter((m) =>
    m.status === 'processing' && (m.kind === 'video' || m.kind === 'audio' || m.kind === 'video_link'))
    .map((m) => ({ ...speechView(m, 's-' + m.id, null), import_state: 'running', import_stage: 'transcribing' }))],
  'GET /kb/imports/{material_id}': [200, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    return { ...speechView(m, 's-' + m.id, null), import_state: m.status === 'ready' ? 'completed'
      : m.status === 'failed' ? 'failed' : 'running', error: m.failure_reason ?? null,
      import_stage: m.status === 'processing' ? 'transcribing' : null };
  }],
  'POST /kb/imports': [201, (w, { body }) => {
    const name = body.title ?? (body.url ? classifyFake(body.url).title ?? 'Video' : ((body.path ?? '').split('/').pop() ?? '').replace(/\.[^.]+$/, ''));
    const m = newMaterial(w, name, body.url ? 'video_link' : 'audio', body.folder_id ?? w.lastFolderId, 'processing', []);
    return { ...speechView(m, `s-${m.id}`, null), import_state: 'running', import_stage: 'transcribing' };
  }],
  'POST /kb/imports/{material_id}/cancel': [200, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    Object.assign(m, { status: 'failed', failure_reason: 'The import was cancelled.', can_retry: true });
    return { ...speechView(m, `s-${m.id}`, null), import_state: 'cancelled', import_stage: null };
  }],
  'POST /kb/imports/{material_id}/retry': [200, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    if (!m.can_retry) {
      fail(409, 'Only a failed or interrupted import can be retried.');
    }
    Object.assign(m, { status: 'processing', failure_reason: null, can_retry: false });
    return { ...speechView(m, `s-${m.id}`, null), import_state: 'running', import_stage: 'transcribing' };
  }],

  // -- recognition fixes --
  'POST /kb/corrections/{correction_id}/revert': [200, (w, { path }) => applyCorrection(w, findCorrection(w, path.correction_id), 'revert')],
  'POST /kb/corrections/{correction_id}/accept': [200, (w, { path }) => applyCorrection(w, findCorrection(w, path.correction_id), 'accept')],
  'POST /kb/corrections/{correction_id}/keep': [200, (w, { path }) => applyCorrection(w, findCorrection(w, path.correction_id), 'keep')],
  'POST /kb/corrections/{correction_id}/reapply': [200, (w, { path }) => applyCorrection(w, findCorrection(w, path.correction_id), 'reapply')],

  // -- jobs --
  // Like ingest/service.py retry_failed: every readable material whose wiki job failed is queued again.
  'POST /kb/jobs/retry-failed': [200, (w) => w.materials.filter((m) => m.wiki.state === 'failed' && m.status !== 'failed').map((m) => {
    const job = newJob(w, 'ingest', m.id, 'queued', 'Queued');
    m.wiki = materialWiki('queued', { job_id: job.id });
    m.wiki_state = 'queued';
    return job;
  })],
  'GET /kb/jobs': [200, (w, { query }) => w.jobs.filter((j) => !query.material_id || j.material_id === query.material_id)],
  'GET /kb/jobs/{job_id}': [200, (w, { path }) => w.jobs.find((j) => j.id === path.job_id) ?? fail(404, 'Job not found.')],
  'POST /kb/jobs/{job_id}/continue': [202, (w, { path }) => {
    const job = w.jobs.find((j) => j.id === path.job_id) ?? fail(404, 'Job not found.');
    if (!job.engine_pause) {
      fail(409, 'This job is not waiting for an engine’s usage limit.');
    }
    Object.assign(job, { state: 'queued', label: 'Queued', engine_pause: null, error: null, error_code: null });
    const material = w.materials.find((m) => m.id === job.material_id);
    if (material) {
      material.wiki = materialWiki('queued', { job_id: job.id });
      material.wiki_state = 'queued';
    }
    return job;
  }],
  'POST /kb/jobs/{job_id}/cancel': [200, (w, { path }) => {
    const job = w.jobs.find((j) => j.id === path.job_id) ?? fail(404, 'Job not found.');
    Object.assign(job, { state: 'cancelled', label: 'Cancelled', engine_pause: null, error: null, error_code: null });
    const material = w.materials.find((m) => m.id === job.material_id);
    if (material) {
      material.wiki = materialWiki('not_in_wiki');
      material.wiki_state = 'not_in_wiki';
    }
    return job;
  }],

  // -- wiki --
  'GET /kb/wiki/catalog/counts': [200, (w) => {
    const counts: Record<string, number> = {};
    for (const p of w.pages) { if (p.kind !== 'deck' && p.kind !== 'test') { counts[p.kind] = (counts[p.kind] ?? 0) + 1; } }
    return counts;
  }],
  'GET /kb/wiki/catalog': [200, (w, { query }) => {
    const list = query.ids ? String(query.ids).split(',').flatMap((id) => w.pages.filter((p) => p.id === id && p.kind !== 'deck' && p.kind !== 'test'))
      : w.pages.filter((p) => p.kind === query.kind && (!query.after_id || p.title.toLowerCase() > String(query.after_key).toLowerCase()
        || (p.title.toLowerCase() === String(query.after_key).toLowerCase() && p.id > String(query.after_id))))
        .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()) || a.id.localeCompare(b.id));
    return list.slice(0, Number(query.limit ?? 50)).map(({ id, title, kind }) => ({ id, title, kind }));
  }],
  // Decks and tests are not in the wiki's list unless asked by kind (N4-7).
  'GET /kb/wiki/pages': [200, (w, { query }) => w.pages.filter((p) => (query.kind ? p.kind === query.kind : p.kind !== 'deck' && p.kind !== 'test')
    && (!query.folder_id || p.folders.includes(query.folder_id))).map(pageSummary)],
  'GET /kb/wiki/pages/{page_id}': [200, (w, { path }) => findPage(w, path.page_id)],
  'GET /kb/wiki/pages/{page_id}/history': [200, (w, { path }) => {
    const rows = revisions(w, findPage(w, path.page_id));
    return { versions: rows.map((page, i) => {
      const previous = rows[i - 1]?.blocks ?? [];
      return { version: i + 1, at: page.updated_at ?? new Date().toISOString(),
        by: i ? 'user' as const : 'agent' as const, summary: i ? 'Edited your note' : 'Page created',
        added: changes(page.blocks, previous), removed: changes(previous, page.blocks) };
    }).reverse() };
  }],
  'POST /kb/wiki/pages/{page_id}/history/{version}/restore': [200, (w, { path }) => {
    const page = findPage(w, path.page_id);
    const rows = revisions(w, page);
    const before = rows[path.version - 1] ?? fail(404, 'Page version not found.');
    const after = rows[path.version];
    if (after) {
      page.blocks = page.blocks.filter((b) => !after.blocks.some((a) => a.id === b.id && blockChanged(a, before.blocks)));
      before.blocks.forEach((b, i) => { if (blockChanged(b, after.blocks)) { page.blocks.splice(i, 0, structuredClone(b)); } });
      rows.push(structuredClone(page));
    }
    return page;
  }],
  // B20: rename (links follow), delete with a preview (links unlinked, sources kept).
  'PATCH /kb/wiki/pages/{page_id}': [200, (w, { path, body }) => {
    const page = findPage(w, path.page_id);
    const title = body.title.trim();
    if (!title || title.includes('/')) {
      fail(422, 'A name can’t contain “/”.');
    }
    if (w.pages.some((p) => p.id !== page.id && p.kind === page.kind && p.title.toLowerCase() === title.toLowerCase())) {
      fail(409, 'A page with this name already exists here. Choose another name.');
    }
    page.title = title;
    for (const other of w.pages) {
      for (const ref of [...other.related, ...other.mentioned_in]) {
        if (ref.id === page.id) { ref.title = title;
      } }
      for (const b of other.blocks) {
        for (const l of b.links ?? []) { if (l.page?.id === page.id) { l.page.title = title;
      } } }
    }
    return page;
  }],
  'GET /kb/wiki/pages/{page_id}/delete-preview': [200, (w, { path }) => pageDeletePreview(w, findPage(w, path.page_id))],
  'DELETE /kb/wiki/pages/{page_id}': [200, (w, { path }) => {
    const page = findPage(w, path.page_id);
    const preview = pageDeletePreview(w, page);
    w.pages = w.pages.filter((p) => p.id !== page.id);
    delete w.revisions?.[page.id];
    for (const other of w.pages) {
      other.related = other.related.filter((r) => r.id !== page.id);
      other.mentioned_in = other.mentioned_in.filter((r) => r.id !== page.id);
      for (const b of other.blocks) {
        if (b.links) { b.links = b.links.filter((l) => l.page?.id !== page.id);
      } }
    }
    return preview;
  }],
  'POST /kb/wiki/pages/{page_id}/blocks': [201, (w, { path, body }) => {
    const page = findPage(w, path.page_id);
    const rows = revisions(w, page);
    page.blocks.push(block(`u${++w.seq}`, 'user_note', body.section ?? 'My notes', body.text));
    rows.push(structuredClone(page));
    return page;
  }],
  'PUT /kb/wiki/pages/{page_id}/blocks/{block_id}': [200, (w, { path, body }) => {
    const page = findPage(w, path.page_id);
    const b = page.blocks.find((x) => x.id === path.block_id) ?? fail(404, 'Block not found.');
    const rows = revisions(w, page);
    b.text = body.text;
    if (b.owner === 'agent') {
      b.owner = 'user_edited';
    }
    rows.push(structuredClone(page));
    return page;
  }],
  'DELETE /kb/wiki/pages/{page_id}/blocks/{block_id}': [200, (w, { path }) => {
    const page = findPage(w, path.page_id);
    const b = page.blocks.find((x) => x.id === path.block_id) ?? fail(404, 'Block not found.');
    // Like wiki/edit.py delete_note: own notes and connections SKAZ wrote (`c-link-*`) only.
    if (b.owner !== 'user' && !(b.kind === 'connection' && b.id.startsWith('c-link-'))) {
      fail(409, 'Only your own notes and connections can be deleted. Edit the statement or ask the agent to recheck it.');
    }
    const rows = revisions(w, page);
    page.blocks = page.blocks.filter((x) => x !== b);
    rows.push(structuredClone(page));
    return page;
  }],
  'POST /kb/wiki/pages/{page_id}/blocks/{block_id}/recheck': [202, (w, { path }) => {
    const page = findPage(w, path.page_id);
    const b = page.blocks.find((x) => x.id === path.block_id) ?? fail(404, 'Block not found.');
    b.owner = 'agent';
    return newJob(w, 'recheck', page.sources[0] ?? null, 'done', 'Re-checking against sources');
  }],
  'POST /kb/wiki/connections/find': [202, (w) => {
    // Like WikiService.find_connections_now: no job without a ready wiki agent (QA A13).
    const agent = w.agents.agents.find((a) => a.id === (w.wiki.wiki_engine ?? w.agents.default));
    if (agent?.state !== 'ready') {
      fail(409, `Finding connections needs a connected agent. ${agent?.name ?? 'The agent'} is not ready. Set one up in Settings → Accounts & keys.`);
    }
    return newJob(w, 'connections', null, 'running', 'Finding connections');
  }],
  'GET /kb/graph': [200, (w, { query }) => {
    const folder = query.folder_id;
    if (!folder) { return w.graph; }
    const nodes = w.graph.nodes.filter((n) => n.folder_ids.includes(folder));
    const ids = new Set(nodes.map((n) => n.id));
    return { nodes, edges: w.graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target)) };
  }],

  // -- recordings --
  'GET /kb/recordings/defaults': [200, (w) => ({ folder_id: w.lastFolderId })],
  'POST /kb/recordings': [201, (w, { body }) => {
    const m = newMaterial(w, 'Recording 15 Oct, 09:00', 'recording', body.folder_id ?? w.lastFolderId, 'recording', []);
    m.translation = w.settings.native_recording_mode === 'translation'
      ? { language: String(w.settings.translation_target_language), fragments: [] } : null;
    const view = speechView(m, `s-${m.id}`, 'recording');
    w.recordings[m.id] = view;
    return view;
  }],
  'GET /kb/recordings/{material_id}': [200, (w, { path }) => findRecording(w, path.material_id).view],
  'GET /kb/recordings/{material_id}/live': [200, (w, { path, query }) => {
    const { material } = findRecording(w, path.material_id);
    // Without continuous speech the recording grows: every read closes the next sentence of the lecture.
    if (material.status === 'recording' && w.liveOpen === undefined) {
      growLive(material);
    }
    const last = material.fragments.at(-1);
    const at = last?.end_ms ?? 0;
    return {
      material_id: material.id, after_seg: last?.seg ?? 0, stream: w.liveTranscription ?? 'streaming',
      monologues: w.liveOpen ? [{ speaker: 'Speaker 1', start_ms: at, end_ms: at + 60_000, text: w.liveOpen }] : [],
      partial: { speaker: null, text: w.liveTail, translation: 'Получается, что cross-entropy в машинном обучении —' },
      // Only what was added after the fragment the caller has (the live panel appends it).
      fragments: query.since_seg === undefined || query.since_seg === null ? []
        : structuredClone(material.fragments.filter((f) => f.seg > Number(query.since_seg))),
    };
  }],
  'POST /kb/recordings/{material_id}/stop': [200, (w, { path }) => setRecording(w, path.material_id, 'ready', 'stopped')],
  'POST /kb/recordings/{material_id}/pause': [200, (w, { path }) => setRecording(w, path.material_id, 'ready', 'paused')],
  'POST /kb/recordings/{material_id}/resume': [200, (w, { path }) => setRecording(w, path.material_id, 'recording', 'recording')],

  // -- chats --
  'GET /kb/chats/archived': [200, (w, { query }) => ({
    chats: w.chats.filter((c) => c.id !== WIKI_STUDY_CHAT && c.archived)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
      .slice(0, query.limit ?? 500).map(chatSummary),
  })],
  'POST /kb/chats/{chat_id}/messages/{message_id}/branch': [201, (w, { path }) => {
    const source = findChat(w, path.chat_id);
    const target = findMessage(source, path.message_id);
    if (source.state === 'answering') { return fail(409, 'The agent is still answering in this chat.'); }
    const at = clock(w, ++w.seq);
    const id = `c${w.seq}`;
    const messages = structuredClone(source.messages.slice(0, source.messages.indexOf(target) + 1));
    const ids = new Map(messages.map((message) => [message.id, `${id}-${message.seq}`]));
    for (const message of messages) {
      message.id = ids.get(message.id) ?? fail(404, 'Message not found.');
      const selection = message.input?.selection;
      if (selection) { selection.message_id = ids.get(selection.message_id) ?? selection.message_id; }
      for (const quote of message.input?.quotes ?? []) {
        if (quote.source === 'chat' && quote.id === source.id && quote.message_id && ids.has(quote.message_id)) {
          quote.id = id;
          quote.message_id = ids.get(quote.message_id);
        }
      }
    }
    const copy: KbChat = {
      ...structuredClone(source), id, title: `Branch of ${source.title}`.slice(0, 200), cursor: 0, messages,
      created_at: at, updated_at: at, archived: false, pinned: false, unread: false, research_task_id: null,
      discuss_finding: null, branch_of: { id: source.id, title: source.title, seq: target.seq },
      last_preview: target.parts.map((p) => p.type === 'text' ? p.text : '').join(''),
    };
    const rules = w.chatSearchRules?.[source.id];
    if (rules && w.chatSearchRules) {
      w.chatSearchRules[id] = { ...structuredClone(rules), everywhere_once: false };
    }
    w.chats.push(copy);
    w.chatEvents[id] = [];
    touchList(w, copy);
    return structuredClone(copy);
  }],
  'POST /kb/chats/{chat_id}/archive': [200, (w, { path }) => setArchived(w, path.chat_id, true)],
  'POST /kb/chats/{chat_id}/restore': [200, (w, { path }) => setArchived(w, path.chat_id, false)],
  'GET /kb/chats/count': [200, (w) => w.chats.filter((c) => c.id !== WIKI_STUDY_CHAT && !c.archived).length],
  'GET /kb/chats': [200, (w, { query }) => {
    const text = typeof query.q === 'string' ? query.q.trim() : '';
    const chats = w.chats.filter((c) => c.id !== WIKI_STUDY_CHAT && (text || !c.archived)); // never listed (bug 1)
    let list = (text ? chats.filter((c) => chatMatches(c, text)) : chats).map(chatSummary);
    if (query.filter === 'pinned') {
      list = list.filter((c) => c.pinned);
    }
    if (query.filter === 'recording') {
      list = list.filter((c) => c.recording_material_id);
    }
    const folder = query.folder_id;
    if (folder) {
      list = list.filter((c) => c.folder_ids.includes(folder));
    }
    if (query.after_id) { list = list.filter((c) => c.updated_at < String(query.after_key) || (c.updated_at === query.after_key && c.id < String(query.after_id))); }
    list.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || (query.paged ? b.id.localeCompare(a.id) : 0));
    return typeof query.limit === 'number' ? list.slice(0, query.limit) : list;
  }],
  'GET /kb/chats/events': [200, (w, { query }) => ({
    chats: w.listChanges.filter((c) => c.seq > Number(query.after ?? 0)).map((c) => c.chat), cursor: w.listCursor,
  })],
  'POST /kb/chats': [201, (w, { body }) => {
    const engine = body?.engine ?? w.agents.default;
    const a = w.agents.agents.find((x) => x.id === engine);
    if (!a || a.state !== 'ready') {
      return fail(409, `${a?.name ?? 'This agent'} isn’t ready: ${a?.reason ?? 'unavailable'}`);
    }
    const recording = body?.recording_material_id ?? null;
    const at = clock(w, ++w.seq);
    const c: KbChat = {
      id: `c${w.seq}`, title: body?.title ?? (recording ? w.materials.find((m) => m.id === recording)?.title ?? 'Recording' : 'New chat'),
      pinned: false, engine: a.id, model: body?.model ?? a.current_model, effort: body?.effort ?? 'medium', created_at: at, updated_at: at,
      last_preview: '', recording_material_id: recording, folder_ids: [], state: 'idle', unread: false, messages: [], cursor: 0,
    };
    if (body?.search_rules) {
      applyFakeChatRules(w, c.id, body.search_rules, fail);
    } else if (w.searchSettings?.focus) {
      const focus = w.searchSettings.focus;
      applyFakeChatRules(w, c.id, { ...focus, sources: focus.sources.map((s) => s.id), excluded: focus.excluded.map((s) => s.id) }, fail);
    }
    w.chats.push(c);
    w.chatEvents[c.id] = [];
    touchList(w, c);
    if (body?.model) {
      a.last_choice = { model: body.model, effort: body.effort ?? null };
    }
    return structuredClone(c);
  }],
  // Models screen v2: a choice made in New chat, before the chat exists; checked like a chat's.
  'PUT /kb/chats/last-choice': [204, (w, { body }) => {
    const a = w.agents.agents.find((x) => x.id === body.engine);
    if (!a) {
      return fail(422, 'Unknown agent.');
    }
    const m = body.model ? a.models.find((x) => x.id === body.model) : undefined;
    if (body.model && !m) {
      fail(422, `${a.name} has no model ${body.model}.`);
    }
    if (body.effort && !m?.efforts.includes(body.effort)) {
      fail(422, 'This model has no such reasoning.');
    }
    a.last_choice = { model: body.model ?? null, effort: body.effort ?? null };
    return undefined;
  }],
  'GET /kb/chats/{chat_id}': [200, (w, { path }) => structuredClone(findChat(w, path.chat_id))],
  'PATCH /kb/chats/{chat_id}': [200, (w, { path, body }) => {
    const c = findChat(w, path.chat_id);
    if (typeof body.title === 'string') {
      c.title = body.title;
    }
    if (typeof body.pinned === 'boolean') {
      c.pinned = body.pinned;
    }
    if (body.engine && body.engine !== c.engine) {
      const a = w.agents.agents.find((x) => x.id === body.engine);
      if (!a || a.state !== 'ready') {
        return fail(409, `${a?.name ?? 'This agent'} can’t answer now: ${a?.reason ?? 'unavailable'}`);
      }
      c.engine = a.id;
      c.model = body.model ?? a.current_model;
      const sys = chatMessage(`${c.id}-s${++w.seq}`, (c.messages.at(-1)?.seq ?? 0) + 1, 'system', clock(w), [{ type: 'text', text: `Switched to ${a.name}` }], { engine: a.id });
      c.messages.push(sys);
      pushEvent(w, c.id, { type: 'message', message_id: sys.id, message: structuredClone(sys) });
    } else if (typeof body.model === 'string' && body.model !== c.model) {
      // As the backend (chats/service.py `_switch_note`): a model change is recorded; an effort change is not.
      c.model = body.model;
      const label = w.agents.agents.find((x) => x.id === c.engine)?.models.find((x) => x.id === body.model)?.label ?? body.model;
      const sys = chatMessage(`${c.id}-s${++w.seq}`, (c.messages.at(-1)?.seq ?? 0) + 1, 'system', clock(w), [{ type: 'text', text: `Model changed to ${label}` }], { engine: c.engine });
      c.messages.push(sys);
      pushEvent(w, c.id, { type: 'message', message_id: sys.id, message: structuredClone(sys) });
    }
    if (typeof body.effort === 'string') {
      c.effort = body.effort;
    }
    if (body.engine || body.model !== undefined || body.effort !== undefined) {
      const a = w.agents.agents.find((x) => x.id === c.engine);
      if (a) {
        a.last_choice = { model: c.model, effort: c.effort };
      }
    }
    touchList(w, c);
    return chatSummary(c);
  }],
  'DELETE /kb/chats/{chat_id}': [204, (w, { path }) => {
    findChat(w, path.chat_id);
    w.chats = w.chats.filter((x) => x.id !== path.chat_id);
  }],
  'GET /kb/chats/{chat_id}/events': [200, (w, { path, query }) => {
    const c = findChat(w, path.chat_id);
    return { events: (w.chatEvents[c.id] ?? []).filter((e) => e.seq > Number(query.after ?? 0)), cursor: c.cursor };
  }],
  'POST /kb/chats/{chat_id}/messages': [202, (w, { path, body }) => {
    const c = findChat(w, path.chat_id);
    if (c.archived) { return fail(409, 'Restore this chat to keep asking.'); }
    supersedeQuestions(w, c);
    if (c.state === 'answering') {
      fail(409, 'The agent is still answering in this chat.');
    }
    const user = chatMessage(`${c.id}-u${++w.seq}`, (c.messages.at(-1)?.seq ?? 0) + 1, 'user', clock(w), [{ type: 'text', text: body.text }], {
      input: { text: body.text, mentions: body.mentions ?? [], quotes: body.quotes ?? [], attachments: body.attachments ?? [],
        ...(body.selection && { selection: body.selection }) },
    });
    c.messages.push(user);
    pushEvent(w, c.id, { type: 'message', message_id: user.id, message: structuredClone(user) });
    if (c.title === 'New chat') {
      c.title = body.text.slice(0, 40) || 'New chat';
      pushEvent(w, c.id, { type: 'title', message_id: null, text: c.title });
    }
    const assistant = startAnswer(w, c, body.text);
    touchList(w, c);
    return { user: structuredClone(user), assistant: structuredClone(findMessage(c, assistant.id)) };
  }],
  'POST /kb/chats/{chat_id}/messages/{message_id}/stop': [200, (w, { path }) => {
    const c = findChat(w, path.chat_id);
    const msg = findMessage(c, path.message_id);
    delete w.pendingAnswers[c.id];
    emit(w, c, [{ type: 'state', message_id: msg.id, message: { ...structuredClone(msg), state: 'cancelled' } }]);
    c.state = 'idle';
    touchList(w, c);
    return structuredClone(msg);
  }],
  'POST /kb/chats/{chat_id}/messages/{message_id}/regenerate': [202, (w, { path }) => answerAgain(w, path.chat_id, path.message_id, false)],
  // P2 «Fix in wiki» (chats/wiki_fix.py): written only on this click, while the card still waits.
  'POST /kb/chats/{chat_id}/messages/{message_id}/wiki-fixes/{fix_id}/apply': [200, (w, { path }) => {
    const c = findChat(w, path.chat_id);
    const part = findMessage(c, path.message_id).parts.find((p) => p.type === 'wiki_fix' && p.id === path.fix_id);
    if (!part || part.type !== 'wiki_fix') {
      return fail(404, 'This fix is no longer in the answer.');
    }
    if (part.status === 'proposed') {
      const page = w.pages.find((p) => p.id === part.page.id);
      const target = page?.blocks.find((b) => b.id === part.block_id);
      const changed = target && (target.text !== part.before || target.owner === 'user');
      part.status = w.wikiFixStale || changed ? 'stale' : 'applied';
      if (page && target && part.status === 'applied') {
        const rows = revisions(w, page);
        target.text = part.after;
        target.owner = 'user_edited';
        rows.push(structuredClone(page));
      }
      pushEvent(w, c.id, { type: 'part_update', message_id: path.message_id, part: structuredClone(part) });
    }
    return structuredClone(part);
  }],
  // As chats/service.py `edit`: the question changes in place, everything after it goes, a new answer starts.
  'POST /kb/chats/{chat_id}/messages/{message_id}/edit': [202, (w, { path, body }) => {
    const c = findChat(w, path.chat_id);
    if (c.state === 'answering') {
      fail(409, 'The agent is still answering in this chat. Stop it or wait for the answer.');
    }
    const msg = findMessage(c, path.message_id);
    if (msg.role !== 'user') {
      fail(422, 'Only your own question can be edited.');
    }
    for (const gone of c.messages.filter((m) => m.seq > msg.seq)) {
      pushEvent(w, c.id, { type: 'removed', message_id: gone.id });
    }
    c.messages = c.messages.filter((m) => m.seq <= msg.seq);
    msg.parts = [{ type: 'text', text: body.text }];
    msg.input = { text: body.text, mentions: body.mentions ?? [], quotes: body.quotes ?? [], attachments: body.attachments ?? [] };
    pushEvent(w, c.id, { type: 'message', message_id: msg.id, message: structuredClone(msg) });
    const assistant = startAnswer(w, c, body.text);
    touchList(w, c);
    return { user: structuredClone(msg), assistant: structuredClone(findMessage(c, assistant.id)) };
  }],
  'POST /kb/chats/{chat_id}/messages/{message_id}/resume': [202, (w, { path }) => answerAgain(w, path.chat_id, path.message_id, true)],
  'POST /kb/chats/{chat_id}/messages/{message_id}/save': [200, (w, { path }) => {
    const c = findChat(w, path.chat_id);
    const msg = findMessage(c, path.message_id);
    if (msg.saved_page_id) {
      fail(409, 'This answer is already saved to the wiki.');
    }
    msg.saved_page_id = `p-${msg.id}`;
    emit(w, c, [{ type: 'message', message_id: msg.id, message: structuredClone(msg) }]);
    return { id: msg.saved_page_id, kind: 'analysis', title: c.title, warning: w.saveWarnings?.[msg.id] ?? null };
  }],
  'POST /kb/chats/{chat_id}/save': [200, (w, { path }) => {
    const c = findChat(w, path.chat_id);
    return { id: `p-${c.id}`, kind: 'analysis', title: c.title, warning: w.saveWarnings?.[c.id] ?? null };
  }],
  'GET /kb/chats/{chat_id}/export': [200, (w, { path, query }) => {
    const c = findChat(w, path.chat_id);
    const format = query.format ?? 'markdown';
    if (format !== 'markdown' && format !== 'text' && format !== 'quotes') { return fail(422, 'Invalid format'); }
    const stem = c.title.replaceAll(/[/\\:*?"<>|]/gu, ' ').replaceAll(/\s+/gu, ' ').trim() || 'New chat';
    const file_name = stem + (format === 'text' ? '.txt' : format === 'quotes' ? ' - Quotes.md' : '.md');
    const sources = new Set<string>();
    const quotes: Array<string> = [];
    const turns = c.messages.filter((message) => message.role !== 'system').map((message) => {
      const who = message.role === 'user' ? 'You' : 'Assistant';
      const body = message.parts.map((part) => {
        if (part.type === 'text') { return part.text; }
        if (format === 'text') { return ''; }
        let ref = '';
        if (part.type === 'cite' && part.citation.available) {
          const cite = part.citation;
          ref = '[' + cite.material_title + '](Materials/' + cite.material_id + '.md#%5Eseg-' + cite.seg + ')';
        } else if (part.type === 'page') {
          ref = '[' + part.page.title + '](Wiki/' + part.page.id + '.md)';
        } else if (part.type === 'web_cite') {
          ref = '[' + part.title + '](' + part.url + ')';
        }
        if (ref) { sources.add(ref); }
        return ref;
      }).join('');
      if (format === 'text') { return who + ': ' + body.replaceAll('**', '').replaceAll(/\s+([.!?])/gu, '$1'); }
      for (const line of body.split('\n')) {
        if ([...sources].some((source) => line.includes(source))) { quotes.push('> ' + line); }
      }
      return '## ' + who + '\n\n' + body;
    }).join('\n\n');
    const appendix = sources.size ? '\n\n## Sources\n\n- ' + [...sources].join('\n- ') : '';
    const content = format === 'text' ? turns : format === 'quotes' ? quotes.join('\n\n') : '# ' + c.title + '\n\n' + turns + appendix;
    return { file_name, format, content };
  }],
  'POST /kb/chats/{chat_id}/read': [204, (w, { path }) => {
    const c = findChat(w, path.chat_id);
    c.unread = false;
    touchList(w, c);
  }],
  'GET /kb/mentions': [200, (w, { query }) => {
    // Like the backend: every word of the query is in the title, in any order.
    const words = String(query.q ?? '').toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const has = (t: string) => words.every((w) => t.toLocaleLowerCase().includes(w));
    return {
      pages: w.pages.filter((p) => has(p.title)).map(pageRef),
      materials: w.materials.filter((m) => has(m.title)).map((m): KbRef => ({ type: 'material', id: m.id, title: m.title })),
      chats: w.chats.filter((c) => has(c.title)).map((c): KbRef => ({ type: 'chat', id: c.id, title: c.title })),
    };
  }],

  // -- notifications --
  'GET /kb/notifications': [200, (w, { query }) => {
    const after = Number(query.after ?? 0);
    const items = w.notifications.filter((n) => n.seq > after && (query.include_dismissed === true || !n.dismissed_at));
    const live = w.notifications.filter((n) => !n.dismissed_at);
    return {
      items: [...items].sort((a, b) => b.seq - a.seq),
      cursor: w.notificationSeq,
      unread: live.filter((n) => n.read_at === null).length,
      requires_action: live.filter((n) => n.requires_action && !n.resolved_at).length,
    };
  }],
  'POST /kb/notifications/{notification_id}/read': [204, (w, { path }) => {
    const item = findNotification(w, path.notification_id);
    item.read_at ??= stamp(w);
  }],
  'POST /kb/notifications/read': [204, (w, { body }) => { for (const n of w.notifications) { if (n.seq <= body.up_to_seq) { n.read_at ??= stamp(w); } } }],
  'POST /kb/notifications/{notification_id}/dismiss': [200, (w, { path }) => {
    const n = findNotification(w, path.notification_id);
    n.dismissed_at = stamp(w);
    bump(w, n);
    return structuredClone(n);
  }],
  'POST /kb/notifications/{notification_id}/resolve': [200, (w, { path, body }) => {
    const n = findNotification(w, path.notification_id);
    if (n.resolved_at) {
      fail(409, 'Already decided.');
    }
    const action = n.actions.find((a) => a.id === body.action) ?? fail(422, 'Unknown action.');
    if (action.needs_text && !String(body.text ?? '').trim()) {
      fail(422, 'Enter the text first.');
    }
    // Like link_failures.handle: "Delete" removes the failed material.
    const subject = (n.payload as { material_id?: string }).material_id;
    const ids = n.payload.correction_ids;
    if (n.kind === 'doubtful_corrections' && action.id === 'accept_all' && Array.isArray(ids)) {
      for (const c of w.corrections) {
        if (c.material_id === subject && c.state === 'doubtful' && ids.includes(c.id)) {
          applyCorrection(w, c, 'accept');
        }
      }
    }
    if (action.id === 'delete_material' && subject) {
      w.materials = w.materials.filter((m) => m.id !== subject);
    }
    n.resolved_at = stamp(w);
    n.resolution = action.id;
    bump(w, n);
    return structuredClone(n);
  }],

  // -- search --
  'GET /kb/search': [200, (w, { query }) => search(w, String(query.q ?? ''))],

  // -- settings --
  'GET /kb/settings/notifications': [200, (w) => structuredClone(notificationRules(w))],
  'PUT /kb/settings/notifications': [200, (w, { body }) => {
    const data = notificationRules(w);
    const rule = data.rules.find((r) => r.kind === body.kind);
    if (!rule) { return fail(422, 'Unknown event.'); }
    rule.on = body.on;
    return structuredClone(data);
  }],
  'GET /kb/settings/health': [200, (w) => structuredClone(w.health)],
  'POST /kb/settings/health/{problem_id}/{action_id}': [200, (w, { path }) => {
    if (path.problem_id === 'speech-soniox-consent') {
      // Only the user's click gives the consent; "Recognise on this Mac" switches the service instead.
      if (path.action_id === 'allow_soniox') {
        w.speech.cloud_consent = true;
      }
      else if (path.action_id === 'use_local') {
        w.speech.provider = 'local_whisper';
      }
      syncSpeechConsent(w);
    }
    // The local Whisper model starts downloading (the backend's runtime.local_models.start).
    if (path.problem_id === 'speech-local-model' && (path.action_id === 'download' || path.action_id === 'retry')) {
      w.speech.local_model = { ...w.speech.local_model, state: 'downloading', progress: 0, reason: null };
    }
    for (const s of w.health.sections) {
      s.problems = s.problems.filter((p) => p.id !== path.problem_id);
      if (!s.problems.length) {
        s.state = 'ok';
      }
    }
    return structuredClone(w.health);
  }],
  'GET /kb/settings/keys': [200, (w) => structuredClone(w.keys)],
  'PUT /kb/settings/keys/{provider}': [200, (w, { path, body }) => {
    const p = w.keys.providers.find((x) => x.id === path.provider) ?? fail(404, 'Unknown provider.');
    p.configured = body.key.length > 0;
    p.valid = null;
    p.checked_at = null;
    // As the backend: the decision layer reads the same OpenRouter key.
    if (p.id === 'openrouter') {
      w.decisions.openrouter_key = p.configured;
    }
    return structuredClone(p);
  }],
  'POST /kb/settings/keys/{provider}/check': [200, (w, { path }) => {
    const p = w.keys.providers.find((x) => x.id === path.provider) ?? fail(404, 'Unknown provider.');
    p.checked_at = stamp(w);
    p.valid = p.configured;
    return structuredClone(p);
  }],
  'GET /kb/settings/speech': [200, (w) => structuredClone(w.speech)],
  'PUT /kb/settings/speech': [200, (w, { body }) => {
    Object.assign(w.speech, Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined && value !== null)));
    syncSpeechConsent(w);
    return structuredClone(w.speech);
  }],
  'DELETE /kb/settings/speech/local-model': [200, (w) => {
    const model = w.speech.local_model;
    const deleted = model.state === 'ready' || model.state === 'failed';
    const freed = deleted ? model.size_bytes ?? 0 : 0;
    w.speech.local_model = { ...model, state: 'missing', progress: null, reason: null };
    return { deleted, deleted_bytes: freed, speech: structuredClone(w.speech) };
  }],
  'GET /kb/settings/privacy': [200, (w) => structuredClone(w.privacy)],
  'GET /kb/settings/about': [200, (w) => structuredClone(w.about)],
  'GET /kb/settings/tools': [200, w => ({
    mcp: structuredClone(w.externalTools?.filter(item => item.kind === 'mcp') ?? []),
    skills: [...fakeSkills(w).skills.map(s => ({
      id: s.id, kind: 'skill' as const, name: s.name, version: s.version, built_in: true, active: s.enabled,
    })), ...structuredClone(w.externalTools?.filter(item => item.kind === 'skill') ?? [])],
  })],
  'PATCH /kb/settings/tools/{item_id}': [200, (w, { path, body }) => {
    const item = w.externalTools?.find(tool => tool.id === path.item_id) ?? fail(404, 'Tool not found.');
    item.active = body.active;
    return structuredClone(item);
  }],
  'POST /kb/settings/tools/{item_id}/refresh': [200, (w, { path }) => {
    const item = w.externalTools?.find(tool => tool.id === path.item_id) ?? fail(404, 'Tool not found.');
    if (!item.active) { fail(422, 'Inactive.'); }
    return structuredClone(item);
  }],
  'DELETE /kb/settings/tools/{item_id}': [204, (w, { path }) => {
    if (!w.externalTools?.some(item => item.id === path.item_id)) { fail(404, 'Tool not found.'); }
    w.externalTools = w.externalTools?.filter(item => item.id !== path.item_id);
  }],
  'GET /kb/settings/skills': [200, (w) => fakeSkills(w)],
  'PUT /kb/settings/skills/{skill_id}': [200, (w, { path, body }) => {
    if (path.skill_id !== 'humanizer') {
      fail(404, 'Unknown skill.');
    }
    const off = new Set(w.skillsOff ?? []);
    if (body.enabled) {
      off.delete(path.skill_id);
    } else {
      off.add(path.skill_id);
    }
    w.skillsOff = [...off];
    return fakeSkills(w);
  }],
  'GET /kb/wiki/files/{name}': [200, (w, { path }) => {
    const file = w.wikiFiles?.[path.name] ?? { text: path.name === 'index' ? '# Index\n' : '# Log\n', links: [] };
    return { name: path.name, text: file.text, links: file.links };
  }],
  'GET /kb/export/target': [200, (w, { query }) => {
    const path = String(query.path ?? '');
    const root = w.library.root ?? '';
    if (root && (path === root || path.startsWith(`${root}/`))) {
      return { path, reason: 'Choose a folder outside the SKAZ library: the export is a separate copy.', non_empty: false, entries: 0 };
    }
    const entries = w.exportFolders?.[path] ?? 0;
    return { path, reason: null, non_empty: entries > 0, entries };
  }],
  'POST /kb/export': [202, (w, { body }) => {
    if ((w.exportFolders?.[body.path] ?? 0) > 0 && !body.overwrite) {
      fail(409, 'The folder isn\'t empty. Confirm to replace files with the same names.');
    }
    const job = newJob(w, 'export', null, 'running', 'Exporting');
    job.step = 'exporting';
    job.progress.parts_total = 10;
    job.progress.parts_done = 3;
    return job;
  }],
  'POST /kb/export/items': [200, (w, { body }) => {
    const root = w.library.root ?? '';
    if (root && (body.path === root || body.path.startsWith(`${root}/`))) {
      fail(409, 'Choose a folder outside the SKAZ library: the export is a separate copy.');
    }
    if ((w.exportFolders?.[body.path] ?? 0) > 0 && !body.overwrite) {
      fail(409, 'The folder isn\'t empty. Confirm to replace files with the same names.');
    }
    const written: Array<{ type: 'chat' | 'page' | 'material'; id: string; file: string }> = [];
    const skipped: Array<{ type: 'chat' | 'page' | 'material'; id: string; reason: string }> = [];
    for (const item of body.items) {
      const title = item.type === 'page' ? w.pages.find((p) => p.id === item.id)?.title
        : item.type === 'material' ? w.materials.find((m) => m.id === item.id)?.title : w.chats.find((c) => c.id === item.id)?.title;
      const noun = item.type === 'page' ? 'Page' : item.type === 'material' ? 'Material' : 'Chat';
      if (!title) {
        skipped.push({ type: item.type, id: item.id, reason: `${noun} not found.` });
      }
      else {
        written.push({ type: item.type, id: item.id, file: `${item.type === 'chat' ? 'Chats' : item.type === 'page' ? 'Wiki' : 'Materials'}/${title}.md` });
      }
    }
    w.exportFolders = { ...w.exportFolders, [body.path]: (w.exportFolders?.[body.path] ?? 0) + written.length };
    return { written, skipped };
  }],
  'GET /kb/settings/recognition': [200, (w) => structuredClone(w.recognition ?? { engine: 'same_as_wiki', model: null, effort: null })],
  'PUT /kb/settings/recognition': [200, (w, { body }) => {
    const own = body.engine !== 'same_as_wiki' && body.engine !== 'off';
    if (!own && (body.model || body.effort)) {
      fail(422, 'Choose an agent first: a model and effort go with a chosen agent.');
    }
    w.recognition = { engine: body.engine, model: own ? body.model ?? null : null, effort: own ? body.effort ?? null : null };
    return structuredClone(w.recognition);
  }],
  'POST /kb/materials/{material_id}/recognition-check': [202, (w, { path }) => {
    const m = findMaterial(w, path.material_id);
    if (m.origin?.display_format === 'document' && (m.kind === 'pdf' || m.kind === 'book')) {
      const pages = (w.paperPages?.[m.id] ?? []).filter(({ page }) => !m.fragments.some((f) => f.page === page));
      if (!pages.length) { fail(422, 'There are no scanned pages without text in this document.'); }
      const count = m.fragments.length;
      for (const { page } of pages) {
        const text = w.textRegions?.[m.id]?.regions.filter((r) => r.page === page).map((r) => r.text).join(' ');
        if (text) { m.fragments.push(fragment(m.id, (m.fragments.at(-1)?.seg ?? 0) + 1, text, { page })); }
      }
      if (m.fragments.length === count) {
        const job = newJob(w, 'corrections', m.id, 'failed', 'Reading pages');
        job.error = 'No readable text was found on these pages.';
        return job;
      }
      m.fragment_count = m.fragments.length;
      m.status = 'ready';
      m.failure_reason = null;
      return newJob(w, 'corrections', m.id, 'done', 'Reading pages');
    }
    if (!['recording', 'audio', 'video', 'video_link'].includes(m.kind)) {
      fail(409, 'Only recordings, audio and video are checked for recognition errors.');
    }
    if (w.recognition?.engine === 'off') {
      fail(409, 'The recognition check is off. Turn it on in Settings → Models.');
    }
    const job = newJob(w, 'corrections', m.id, 'running', 'Checking recognition');
    job.step = 'checking_recognition';
    return job;
  }],
  'GET /kb/settings/wiki': [200, (w) => structuredClone(w.wiki)],
  'PUT /kb/settings/wiki': [200, (w, { body }) => {
    // Like ingest/settings.py update_settings (models screen v2): another agent without a model in
    // the request gets its last model and reasoning back.
    const remembered = w.wiki.wiki_remembered ?? {};
    if ('wiki_engine' in body && (body.wiki_engine ?? null) !== w.wiki.wiki_engine) {
      const back = body.wiki_engine && !('wiki_model' in body) ? remembered[body.wiki_engine] : undefined;
      w.wiki.wiki_model = back?.model ?? null;
      w.wiki.wiki_effort = back?.effort ?? null;
    }
    if ('wiki_model' in body && body.wiki_model !== w.wiki.wiki_model && !('wiki_effort' in body)) {
      w.wiki.wiki_effort = null;
    }
    Object.assign(w.wiki, Object.fromEntries(Object.entries(body).filter(([key, value]) => key !== 'wiki_engine' && value !== undefined)));
    if ('wiki_engine' in body) {
      w.wiki.wiki_engine = body.wiki_engine ?? null;
    }
    if (body.wiki_language) {
      w.wiki.wiki_language_chosen = true;
    }
    const engine = w.wiki.wiki_engine;
    if (engine) {
      const next = { ...remembered };
      if (w.wiki.wiki_model) {
        next[engine] = { model: w.wiki.wiki_model, effort: w.wiki.wiki_effort };
      }
      else if ('wiki_model' in body) {
        delete next[engine];
      }
      w.wiki.wiki_remembered = next;
    }
    return structuredClone(w.wiki);
  }],
  'GET /kb/decisions': [200, (w) => structuredClone(w.decisions)],
  'PUT /kb/decisions/provider': [200, (w, { body }) => {
    if (body.provider === 'openrouter_jev' && body.cloud_consent !== true && !w.decisions.cloud_consent) {
      fail(409, 'Confirm that short excerpts may go to OpenRouter.');
    }
    w.decisions.provider = body.provider;
    if (body.cloud_consent === true) {
      w.decisions.cloud_consent = true;
    }
    return structuredClone(w.decisions);
  }],
  'POST /kb/decisions/local/download': [202, (w) => {
    w.decisions.local.state = 'downloading';
    w.decisions.local.progress = 0.12;
    return structuredClone(w.decisions);
  }],
  'POST /kb/decisions/local/cancel': [200, (w) => {
    w.decisions.local.state = 'not_downloaded';
    w.decisions.local.progress = null;
    return structuredClone(w.decisions);
  }],

  // -- agents --
  'GET /kb/agents': [200, (w) => structuredClone(w.agents)],
  'PUT /kb/agents/default': [200, (w, { body }) => { w.agents.default = body.engine; findAgent(w, body.engine).visible = true; return structuredClone(w.agents); }],
  'POST /kb/agents/{engine}/check': [200, (w, { path }) => {
    const a = findAgent(w, path.engine);
    a.checked_at = stamp(w);
    return structuredClone(a);
  }],
  'POST /kb/agents/{engine}/login': [200, (w, { path, body }) => {
    const a = findAgent(w, path.engine);
    if (a.id === 'codex' && body?.consent !== true) {
      fail(409, 'Confirm the ChatGPT privacy notice first.');
    }
    // Accounts & keys v3: the sign-in is followed until it ends (GET …/sign-in); a test may hold or fail it.
    w.signIns = { ...w.signIns, [a.id]: w.signIns?.[a.id] ?? 'done' };
    if (w.signIns[a.id] === 'done') {
      Object.assign(a, { state: 'ready', signed_in: true, reason: null, action: null });
    }
    if (a.id === 'codex') {
      return { engine: a.id, method: 'browser', url: 'https://auth.openai.com/authorize?fake=1',
        message: 'Finish signing in in your browser. SKAZ checks as soon as it’s done.' };
    }
    return { engine: a.id, method: 'terminal', url: null, message: 'Finish in Terminal: sign in there. SKAZ checks as soon as Terminal finishes.' };
  }],
  'GET /kb/agents/{engine}/sign-in': [200, (w, { path }) => {
    const a = findAgent(w, path.engine);
    const state = w.signIns?.[a.id];
    return { engine: a.id, method: state ? (a.id === 'codex' ? 'browser' : 'terminal') : null, state: state ?? 'idle' };
  }],
  // 0.3.1 K2/K4: what the picker shows (the real backend keeps it in SKAZ's settings).
  'PATCH /kb/agents/models': [200, (w, { body }) => {
    for (const change of body.changes) {
      const a = findAgent(w, change.engine);
      const value = change.value ?? true;
      const inProvider = (m: KbAgent['models'][number]) => !change.provider || m.provider === change.provider;
      if (change.kind === 'agent') {
        if (!value && w.agents.default === a.id) {
          fail(409, 'The default agent can’t be hidden. Choose another default agent first.');
        }
        a.visible = value;
      } else if (change.kind === 'provider') {
        const p = a.providers.find((x) => x.id === change.provider);
        if (p) {
          p.visible = value;
        }
      } else if (change.kind === 'model') {
        const m = a.models.find((x) => x.id === change.model);
        if (m) {
          m.selected = value;
        }
      } else if (change.kind === 'favorite') {
        w.agents.favorites = w.agents.favorites.filter((f) => !(f.engine === a.id && f.model === change.model));
        if (value && change.model) {
          w.agents.favorites.push({ engine: a.id, model: change.model });
        }
        const m = a.models.find((x) => x.id === change.model);
        if (m) {
          m.favorite = value;
        }
      } else if (change.kind === 'defaults') {
        a.models.filter(inProvider).forEach((m) => { m.selected = m.default_visible; });
      } else {
        a.models.filter(inProvider).forEach((m) => { m.selected = false; });
      }
      a.models.forEach((m) => { m.visible = m.selected && a.providers.find((p) => p.id === m.provider)?.visible !== false; });
      a.providers = a.providers.map((p) => ({
        ...p, shown: a.models.filter((m) => m.provider === p.id && m.visible).length, total: a.models.filter((m) => m.provider === p.id).length,
      }));
    }
    return structuredClone(w.agents);
  }],
  // -- Hermes providers (0.3.1 K1/K3): Terminal opens are recorded as a running window --
  'GET /kb/agents/hermes/providers': [200, (w) => structuredClone(w.hermesProviders)],
  'POST /kb/agents/hermes/providers/add': [200, (w, { body }) => {
    const item = w.hermesProviders.catalog.find((c) => c.id === body.provider && c.group === body.group)
      ?? fail(404, 'SKAZ doesn’t know this provider. Use “Other provider…” to add it in Hermes.');
    w.hermesProviders.terminal = { provider: item.id, title: `SKAZ opened Hermes to add ${item.name}.`, state: 'running', started_at: stamp(w) };
    return structuredClone(w.hermesProviders);
  }],
  'POST /kb/agents/hermes/providers/other': [200, (w) => {
    w.hermesProviders.terminal = { provider: null, title: 'SKAZ opened Hermes’ credential manager.', state: 'running', started_at: stamp(w) };
    return structuredClone(w.hermesProviders);
  }],
  'POST /kb/agents/hermes/providers/order': [200, (w) => {
    w.hermesProviders.terminal = { provider: null, title: 'SKAZ opened Hermes’ fallback providers.', state: 'running', started_at: stamp(w) };
    return structuredClone(w.hermesProviders);
  }],
  'POST /kb/agents/hermes/providers/{provider}/credentials/{credential_id}/sign-in': [200, (w, { path }) => {
    hermesCredential(w, path.provider, path.credential_id);
    w.hermesProviders.terminal = { provider: path.provider, title: 'SKAZ opened Hermes to sign in again.', state: 'running', started_at: stamp(w) };
    return structuredClone(w.hermesProviders);
  }],
  'POST /kb/agents/hermes/providers/{provider}/credentials/{credential_id}/priority': [200, (w, { path, body }) => {
    const { pool, credential } = hermesCredential(w, path.provider, path.credential_id);
    const rest = pool.credentials.filter((c) => c.id !== credential.id);
    rest.splice(Math.min(body.priority, rest.length), 0, credential);
    pool.credentials = rest.map((c, i) => ({ ...c, index: i + 1, priority: i }));
    return structuredClone(w.hermesProviders);
  }],
  'POST /kb/agents/hermes/providers/{provider}/keys': [200, (w, { path, body }) => {
    const label = body.label.trim();
    if (!label || label.length > 40 || Array.from(label).some((char) => char.charCodeAt(0) < 32)) {
      fail(422, 'Give the key a name of up to 40 characters, on one line.');
    }
    const pool = w.hermesProviders.providers.find((p) => p.id === path.provider);
    if (pool?.credentials.some((c) => c.label === label)) {
      fail(409, `${pool.name} already has a key named “${label}”. Choose another name.`);
    }
    w.hermesProviders.terminal = { provider: path.provider, title: `SKAZ opened Hermes to add the key “${label}”.`, state: 'running', started_at: stamp(w) };
    return structuredClone(w.hermesProviders);
  }],
  'DELETE /kb/agents/hermes/providers/{provider}': [200, (w, { path }) => {
    const pool = w.hermesProviders.providers.find((p) => p.id === path.provider && p.credentials.length > 0)
      ?? fail(404, 'This provider is no longer in Hermes. The list was read again.');
    w.hermesProviders.providers = w.hermesProviders.providers.filter((p) => p !== pool);
    return structuredClone(w.hermesProviders);
  }],
  'DELETE /kb/agents/hermes/providers/{provider}/credentials/{credential_id}': [200, (w, { path }) => {
    const { pool, credential } = hermesCredential(w, path.provider, path.credential_id);
    pool.credentials = pool.credentials.filter((c) => c.id !== credential.id).map((c, i) => ({ ...c, index: i + 1, priority: i }));
    if (pool.credentials.length === 0 && !pool.free_tier) {
      w.hermesProviders.providers = w.hermesProviders.providers.filter((p) => p !== pool);
    }
    return structuredClone(w.hermesProviders);
  }],
  // Accounts & keys v3: Codex, OpenCode and (N6 decision 14) Claude Code sign out of SKAZ's own folders;
  // Hermes refuses (it signs in per provider).
  'POST /kb/agents/{engine}/logout': [200, (w, { path }) => {
    const a = findAgent(w, path.engine);
    if (a.id === 'hermes') {
      fail(409, 'Hermes signs in per provider. Open a provider under Hermes Agent and choose Remove… to sign Hermes out of it.');
    }
    const reason = a.id === 'codex' ? 'Sign in with ChatGPT to use Codex.'
      : a.id === 'claude_code' ? 'Sign in to Claude Code in SKAZ.' : 'Sign in to a model provider to use OpenCode.';
    Object.assign(a, { state: 'signed_out', signed_in: false, reason, action: 'login', models: [], current_model: null });
    return structuredClone(a);
  }],
  'POST /kb/agents/{engine}/install': [202, (w, { path, body }) => {
    const a = findAgent(w, path.engine);
    const action = body?.action ?? (a.state === 'outdated' ? 'update' : 'install');
    const task: KbInstallTask = {
      id: `t${++w.seq}`, engine: a.id, action, state: 'running',
      lines: [{ seq: 1, text: action === 'first_check' ? `Checking ${a.name}…` : `Downloading ${a.name}…`, at: stamp(w) }], cursor: 1, dropped: 0,
      reason: null, version: null, install: a.install, started_at: stamp(w), finished_at: null,
    };
    w.installTasks[task.id] = task;
    a.install_task = task.id;
    return structuredClone(task);
  }],
  'GET /kb/agents/install/{task_id}': [200, (w, { path, query }) => {
    const task = w.installTasks[path.task_id] ?? fail(404, 'Install task not found.');
    return { ...structuredClone(task), lines: task.lines.filter((l) => l.seq > Number(query.after ?? 0)) };
  }],
  'POST /kb/agents/install/{task_id}/cancel': [200, (w, { path }) => {
    const task = w.installTasks[path.task_id] ?? fail(404, 'Install task not found.');
    task.state = 'cancelled';
    task.finished_at = stamp(w);
    return structuredClone(task);
  }],
};

function findCorrection(w: FakeWorld, id: string): KbCorrection {
  return w.corrections.find((c) => c.id === id) ?? fail(404, 'Correction not found.');
}

function pageDeletePreview(w: FakeWorld, page: KbPage) {
  const linking = w.pages.filter((p) => p.id !== page.id).flatMap((p) => {
    const links = p.blocks.flatMap((b) => (b.links ?? []).filter((l) => l.page?.id === page.id).map(() => b.owner));
    const related = links.length ? 0 : [...p.related, ...p.mentioned_in].some((r) => r.id === page.id) ? 1 : 0;
    const total = links.length + related;
    return total ? [{ page: pageRef(p), links: total, in_your_notes: links.filter((o) => o !== 'agent').length }] : [];
  });
  return {
    page: pageRef(page),
    linking_pages: linking,
    links_unlinked: linking.reduce((n, l) => n + l.links, 0),
    user_notes: page.blocks.filter((b) => b.owner !== 'agent').length,
    sources: page.sources.map((id) => ({ id, title: w.materials.find((m) => m.id === id)?.title ?? id })),
  };
}

function findPage(w: FakeWorld, id: string): KbPage {
  return w.pages.find((p) => p.id === id) ?? fail(404, 'Page not found.');
}

function blockChanged(row: KbBlock, against: Array<KbBlock>) {
  return !against.some((b) => b.id === row.id && b.text === row.text);
}

function changes(rows: Array<KbBlock>, against: Array<KbBlock>) {
  return rows.flatMap((row) => blockChanged(row, against) ? [row.text] : []);
}

function revisions(w: FakeWorld, page: KbPage): Array<KbPage> {
  w.revisions ??= {};
  return w.revisions[page.id] ??= [structuredClone(page)];
}

function findMessage(c: KbChat, id: string): KbMessage {
  return c.messages.find((m) => m.id === id) ?? fail(404, 'Message not found.');
}

function findNotification(w: FakeWorld, id: string): KbNotification {
  return w.notifications.find((n) => n.id === id) ?? fail(404, 'Notification not found.');
}

function hermesCredential(w: FakeWorld, provider: string, id: string) {
  const pool = w.hermesProviders.providers.find((p) => p.id === provider);
  const credential = pool?.credentials.find((c) => c.id === id);
  if (!pool || !credential) {
    return fail(404, 'This credential is no longer in Hermes. The list was read again.');
  }
  return { pool, credential };
}

function findAgent(w: FakeWorld, id: string) {
  return w.agents.agents.find((a) => a.id === id) ?? fail(404, 'Unknown agent.');
}

function findRecording(w: FakeWorld, id: string) {
  const view = w.recordings[id];
  const m = w.materials.find((x) => x.id === id);
  if (!view || !m) {
    return fail(404, 'This material is not a recording.');
  }
  return { view, material: m };
}

function setRecording(w: FakeWorld, id: string, status: KbMaterial['status'], state: KbSpeechMaterial['recording_state']): KbSpeechMaterial {
  const { view, material } = findRecording(w, id);
  material.status = status;
  view.status = status;
  view.recording_state = state;
  return view;
}

function answerAgain(w: FakeWorld, chatId: string, messageId: string, resume: boolean) {
  const c = findChat(w, chatId);
  const msg = findMessage(c, messageId);
  if (resume && msg.state !== 'interrupted') {
    fail(409, 'This answer wasn’t interrupted.');
  }
  const idx = c.messages.indexOf(msg);
  const question = c.messages.slice(0, idx).reverse().find((x) => x.role === 'user');
  if (resume) {  // like the backend (2026-10-21): the interrupted answer gives its place to the new one
    c.messages.splice(idx, 1);
    pushEvent(w, c.id, { type: 'removed', message_id: msg.id });
  }
  const answer = startAnswer(w, c, resume ? '' : (question?.input?.text ?? ''));
  if (resume) {
    const at = c.messages.findIndex((x) => x.id === answer.id);
    const [moved] = c.messages.splice(at, 1);
    if (!moved) { return fail(404, 'This message is not in the chat.'); }
    moved.seq = msg.seq;
    c.messages.splice(idx, 0, moved);
  }
  touchList(w, c);
  return { user: structuredClone(question ?? msg), assistant: structuredClone(findMessage(c, answer.id)) };
}

// ---- Old routes the recording reuses (not part of /kb) ----------------------------------------

const LIVE_LINES = [
  ['So Boltzmann wrote the entropy as S equals k times the log of W.', 'Итак, Больцман записал энтропию как S равно k логарифм W.'],
  ['Why a logarithm? So that entropies of two independent systems add up.', 'Почему логарифм? Чтобы энтропии двух независимых систем складывались.'],
  ['Is it the same log as in information theory?', 'Это тот же логарифм, что в теории информации?'],
  ['Exactly. Shannon took the same form — the same entropy, just for messages.', 'Именно. Шеннон взял ту же форму — та же энтропия, только для сообщений.'],
] as const;

function growLive(m: KbMaterial) {
  const i = m.fragments.length;
  const line = LIVE_LINES[i];
  if (!line) { return; }
  const [en, ru] = line;
  const at = Math.round((8.2 + i * 1.5) * 60_000);
  m.fragments.push(fragment(m.id, i + 1, en, { start_ms: at, end_ms: at + 12_000, speaker: i === 2 ? 'Speaker 2' : 'Speaker 1' }));
  m.translation?.fragments.push({ seg: i + 1, speaker: null, text: ru });
  m.fragment_count = m.fragments.length;
}

function serveLegacy(w: FakeWorld, req: BridgeRequest): JsonResponse<unknown> | null {
  const { method, path } = req;
  if (method === 'GET' && path === '/settings') {
    return ok(w.settings);
  }
  if (method === 'PUT' && path === '/settings') { Object.assign(w.settings, req.body); return ok(w.settings); }
  if (method === 'GET' && path === '/logs') {
    return ok(w.activity ?? { entries: [], capacity: 256, dropped: 0 });
  }
  const m = /^\/sessions\/([^/]+)\/live$/.exec(path);
  if (m?.[1] && method === 'GET') {
    return ok({ session_id: m[1], sample_rate: 48_000, saved_samples: 0, next_sequence: 0, transcription: 'inactive', connections: [], gaps: [] });
  }
  return null;
}

// ---- The router -----------------------------------------------------------------------------

interface WireCall {
  path: object;
  query: object;
  body: unknown;
}

// A method accepts the narrower handler from each checked OpenAPI registration. Dispatch
// only pairs arguments with that method after matching its exact route and decoding the path.
interface WireRoute {
  handle(world: FakeWorld, call: WireCall): Spec<KbRoute>['response'] | PSpec<keyof KbPermissionEndpoints>['response'];
}
type RegisteredEntry = readonly [number, WireRoute['handle']];

const AGENT_UPDATE_ROUTES = agentUpdateRoutes(fail);
const SEARCH_RULES_ROUTES = searchRulesRoutes(fail);

/**
 * N6 «Я» routes (fakeMe.ts, typed by types.gen.ts). Undo marks the chat's memory
 * part `undone` and sends the whole message again, as the backend does (`message` feed event).
 */
const ME_ROUTES: FakeRoutes = meRoutes((w, editId) => {
  for (const chat of w.chats) {
    for (const message of chat.messages) {
      const part = (message.parts as ReadonlyArray<{ type: string; edit_id?: string; undone?: boolean }>)
        .find((p) => p.type === 'memory' && p.edit_id === editId);
      if (!part) {
        continue;
      }
      part.undone = true;
      pushEvent(w, chat.id, { type: 'message', message_id: message.id, message: structuredClone(message) });
      touchList(w, chat);
      return;
    }
  }
});

/** P3 study routes (fakeStudyP3.ts): «I did say this», «counted by you». */
const P3_STUDY_ROUTES: FakeRoutes = p3StudyRoutes({ findStudy, studyChanged, fail });
const STUDY_SHELF_ROUTES: FakeRoutes = studyShelfRoutes(fail);

const ROUTE_TABLES = [ROUTES, PERMISSION_ROUTES, P3_STUDY_ROUTES, STUDY_ROUTES, STUDY_SHELF_ROUTES, WEB_ROUTES,
  ME_ROUTES, AGENT_UPDATE_ROUTES, SEARCH_RULES_ROUTES];
const COMPILED = ROUTE_TABLES.flatMap((table) => Object.entries<RegisteredEntry | undefined>(table)).flatMap(([route, entry]) => {
  if (!entry) { return []; }
  const space = route.indexOf(' ');
  const names: Array<string> = [];
  const source = route.slice(space + 1).replaceAll(/[.*+?^$()|[\]\\]/g, String.raw`\$&`).replaceAll(/\{([^}]+)\}/g, (_, name: string) => {
    names.push(name);
    return '([^/]+)';
  });
  return [{ route, method: route.slice(0, space), pattern: new RegExp(`^${source}$`), names, entry }];
});

/** Routes the fake answers (for the IPC-policy test: each one is a real backend route). */
export const FAKE_ROUTES = COMPILED.map(({ route }) => route);

/** Routes that need a connected library, like the backend's 503. */
const NEEDS_LIBRARY = /^\/kb\/(folders|materials|notifications|chats|search|mentions|imports|wiki|graph|jobs|recordings|links|corrections|study|study-library)(\/|$)/;

const ok = <T,>(data: T, status = 200): JsonResponse<T> => ({ ok: true, status, data });
const failed = (status: number, detail: string): JsonResponse<never> => ({ ok: false, status, detail });

export function fakeRequest(answer: (request: BridgeRequest) => Promise<JsonResponse<unknown>>): BridgeApi['request'] {
  // The bridge caller chooses T from the route contract. The fake's exact handlers are
  // checked where they are registered, and this wrapper preserves the original response.
  function request<T = unknown>(req: BridgeRequest): Promise<JsonResponse<T>>;
  function request(req: BridgeRequest): Promise<JsonResponse<unknown>> {
    return answer(req);
  }
  return request;
}

/**
 * Serve one bridge request from the world. Unknown routes answer `null`: the caller decides
 * (fakeBridge answers like the IPC policy, the smokes record them).
 */
export function serveFake(world: FakeWorld, req: BridgeRequest): JsonResponse<unknown> | null {
  const { method, path } = req;
  world.log.push({ method, path, body: req.body });
  const forced = world.failures[`${method} ${path}`];
  if (forced) {
    delete world.failures[`${method} ${path}`];
    return failed(forced.status, forced.detail);
  }
  if (world.missing?.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
    return failed(404, 'Not Found');
  }
  if (!path.startsWith('/kb/')) {
    return serveLegacy(world, req);
  }
  if (NEEDS_LIBRARY.test(path) && world.library.state !== 'ready') {
    return failed(503, 'The library is not connected. Choose where to keep it.');
  }
  for (const route of COMPILED) {
    if (route.method !== method) {
      continue;
    }
    const match = route.pattern.exec(path);
    if (!match) {
      continue;
    }
    const params: Record<string, string | number> = {};
    for (const [i, name] of route.names.entries()) {
      const capture = match[i + 1];
      if (capture === undefined) { throw new Error(`Missing path capture for ${name} in ${route.route}`); }
      const value = decodeURIComponent(capture);
      params[name] = name === 'seg' ? Number(value) : value;
    }
    const [status, handle] = route.entry;
    try {
      const data = handle(world, { path: params, query: req.query ?? {}, body: req.body ?? {} });
      if (path === '/kb/study/decks/preview') { return { ok: true, status, data, deckTag: '"' + 'a'.repeat(64) + '"' }; }
      if (path === '/kb/study/decks' && method === 'POST') {
        return { ok: true, status, data, deckPageId: world.pages.at(-1)?.id };
      }
      return ok(data === undefined ? null : data, status);
    } catch (error) {
      if (error instanceof FakeHttpError) {
        return failed(error.status, error.detail);
      }
      throw error;
    }
  }
  return null;
}

/** The fake `bridge.dictate` (main → POST /kb/dictation). */
export function fakeDictate(world: FakeWorld) {
  return async (wav: ArrayBuffer, language?: string): Promise<JsonResponse<KbDictation>> => {
    void wav;
    if ('status' in world.dictation) {
      return failed(world.dictation.status, world.dictation.detail);
    }
    return ok({ text: world.dictation.text, language: language ?? 'en', provider: 'soniox' });
  };
}

/** Native audio stand-in: acknowledges PCM exactly as main does (sequence + sample clock). */
export function fakeNative() {
  const sessions = new Map<string, { rate: number; samples: number; next: number }>();
  const failures = new Set<(f: { sessionId: string; code: 'transcription_failed'; reason?: string }) => void>();
  return {
    sessions,
    fail(sessionId: string, reason: string) { for (const l of failures) { l({ sessionId, code: 'transcription_failed', reason }); } },
    openNative: async (sessionId: string, sampleRate: number): Promise<JsonResponse<NativeOpened>> => {
      const s = sessions.get(sessionId) ?? { rate: sampleRate, samples: 0, next: 0 };
      sessions.set(sessionId, s);
      return ok({ connection_id: `c-${sessionId}`, sample_rate: s.rate, saved_samples: s.samples, next_sequence: s.next, transcription: 'connecting', audio_retained: true });
    },
    sendNativeAudio: async (sessionId: string, meta: NativeAudioMeta, pcm: ArrayBuffer): Promise<JsonResponse<NativeSaved>> => {
      const s = sessions.get(sessionId);
      if (!s || meta.sequence !== s.next || meta.startSample !== s.samples) {
        return failed(409, 'Out of order.');
      }
      s.samples += pcm.byteLength / 2;
      s.next += 1;
      return ok({ sequence: meta.sequence, saved_samples: s.samples, duplicate: false });
    },
    endNative: async (sessionId: string, action: 'pause' | 'stop'): Promise<JsonResponse<NativeStopped>> => {
      const s = sessions.get(sessionId);
      return ok({ saved_samples: s?.samples ?? 0, transcription_complete: true, status: action === 'pause' ? 'paused' : 'stopped' });
    },
    onNativeFailure: (listener: (f: { sessionId: string; code: 'transcription_failed'; reason?: string }) => void) => {
      failures.add(listener);
      return () => { failures.delete(listener); };
    },
  };
}

function notificationRules(world: FakeWorld) {
  return world.notifyRules ??= { rules: [
    { kind: 'decisions', on: true }, { kind: 'materials_ready', on: true },
    { kind: 'connections', on: false }, { kind: 'exports', on: true },
  ] };
}

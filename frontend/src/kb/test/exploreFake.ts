// Explore routes shared by the browser harness and component tests. No test-runner imports.
import type { BridgeRequest, JsonResponse } from '../../api/bridge';
import type {
  KbArea, KbAreaMap, KbAreaMaterial, KbFinding, KbFindingOrigin, KbPage, KbSearch, KbTopicLabelling, KbWeeklyCheck, KbWeeklySettings,
} from '../../api/kb/types.gen';
import { contractFixtures as f } from '../api/fake/fixtures';

const clone = <T,>(value: T): T => structuredClone(value);

/** An own topic as the map reads it: its size is the concepts it gives the wiki. */
export const wikiArea = (id: string, name: string, concepts: number, materials: number, extra: Partial<KbArea> = {}): KbArea => ({
  ...f.KbArea, id, name, original_name: name, parent_id: null, taxonomy_id: null, level: 'custom', topic_ids: [], hidden: false,
  pinned: false, has_children: false, children_covered: 0, children_total: 0, pages: concepts, concepts, top_concepts: [],
  sources: materials, materials, new_findings: 0, marked_materials: 0, wiki_share: concepts / 1432, depth: 'dense', gap_reason: null,
  ...extra,
});

export const searchFixture = (id: string, name: string, extra: Partial<KbSearch> = {}): KbSearch => ({
  ...f.KbSearch, id, name, owner: 'explore', area_id: null, query: '', state: 'done', stage: 'ready', stop_reason: null,
  origin: { kind: extra.owner === 'weekly' ? 'library' : 'search' },
  checkpoint_id: null, checkpoint_revision: null, found: 50, fit: 12, new: 4, no_text: 2, unseen: 3, ...extra,
});

export const findingFixture = (id: string, title: string, extra: Partial<KbFinding> = {}, work: Partial<KbFinding['work']> = {}): KbFinding => ({
  ...f.KbFinding, id, run_id: 'run-1', task_id: null, area_id: null, label: 'new', wiki_refs: [], material_id: null,
  state: 'new', access: 'open', read_url: `https://arxiv.org/html/${id}`, new_line: 'It fixes a gap in how experts are balanced',
  has_abstract: true, discuss_chat_id: null,
  work: { ...f.KbScienceWork, id: `work-${id}`, title, authors: ['Ada Lovelace', 'Alan Turing'], venue: 'Fixture Journal',
    abstract: `Abstract of ${title}.`, publication_type: 'article', publication: { ...f.KbScienceWork.publication, year: 2026 }, ...work },
  ...extra,
});

export interface ExploreWorld {
  pages: Array<Pick<KbPage, 'id' | 'title' | 'kind' | 'sources'>>;
  areas: Array<KbArea>;
  materials: Record<string, Array<KbAreaMaterial>>;
  searches: Array<KbSearch>;
  findings: Array<KbFinding>;
  weekly: KbWeeklySettings;
  weeklyCheck: KbWeeklyCheck;
  unsorted: number;
  labelling: KbTopicLabelling;
  parallelLimit: number;
  /** `METHOD /path` → the failure to answer instead of the route (a call that goes wrong). */
  failing: Record<string, { status: number; detail: string; code?: string }>;
}

export function material(id: string, title: string, concepts?: number): KbAreaMaterial {
  const [seed] = f.KbAreaMaterials.materials;
  if (!seed) { throw new Error('Missing fixture area material'); }
  return { ...seed, material_id: id, title, ...(concepts !== undefined && { concepts }) };
}

/** The wiki of the prototype in small: six topics, one with subtopics and a leaf with materials. */
export function exploreWorld(over: Partial<ExploreWorld> = {}): ExploreWorld {
  return {
    areas: [
      wikiArea('ml', 'Machine learning', 457, 19, { top_concepts: ['Gradient descent', 'Regularization'] }),
      wikiArea('agents', 'AI agents', 249, 24),
      wikiArea('biz', 'Business communication', 270, 6),
      wikiArea('sus', 'Sustainable business', 218, 6),
      wikiArea('llm', 'LLM systems', 174, 34, { has_children: true, new_findings: 47, top_concepts: ['KV cache', 'Attention'] }),
      wikiArea('data', 'Data engineering', 119, 4),
      wikiArea('arch', 'Model architectures', 34, 4, { parent_id: 'llm', top_concepts: ['Mixture of Experts (MoE)'] }),
      wikiArea('inf', 'Inference optimization', 60, 9, { parent_id: 'llm' }),
    ],
    materials: { arch: [material('m-gpt', 'Transformer и GPT', 16), material('m-moe', 'MoE — смесь экспертов', 8), material('m-dense', 'Dense models', 6)] },
    searches: [], findings: [], pages: [], unsorted: 0, parallelLimit: 3, failing: {},
    labelling: { ...f.KbTopicLabelling, state: 'idle', job_id: null, done: 93, total: 93, reason_code: null, engine: null },
    weekly: { ...f.KbWeeklySettings, enabled: true, latest_check_id: null, candidates_waiting: 0, next_due_at: '2026-11-16T12:00:00Z' },
    weeklyCheck: { ...f.KbWeeklyCheck, id: 'check-1', candidate_ids: [] },
    ...over,
  };
}

const ok = <T,>(data: T): JsonResponse<T> => ({ ok: true, status: 200, data: clone(data) });
const unseenOf = (world: ExploreWorld, runId: string): number => world.findings.filter((x) => x.run_id === runId && x.state === 'new').length;

export function gapOrigin(page: ExploreWorld['pages'][number]): KbFindingOrigin | null {
  if (page.kind !== 'concept' || page.sources.length > 1) { return null; }
  return {
    kind: 'wiki_gap', page_id: page.id, page_title: page.title,
    note: `«${page.title}» has ${page.sources.length ? 'only one source' : 'no sources'}`,
  };
}

function originCounts(findings: Array<KbFinding>) {
  const counts = { search: 0, chat: 0, wiki_gap: 0, library: 0, all: 0 };
  for (const item of findings) {
    if (item.material_id || item.importing || item.state === 'importing' || item.state === 'dismissed' || item.state === 'materials') {
      continue;
    }
    counts[item.origin.kind]++;
    counts.all++;
  }
  return counts;
}

const rank = { new: 0, contradicts: 1, branch: 1, extends: 2, covered: 3 };
const newPoints = (item: KbFinding) => item.theses.filter(thesis => thesis.label === 'new').length;
const forYou = (a: KbFinding, b: KbFinding) => rank[a.label] - rank[b.label] || newPoints(b) - newPoints(a)
  || (b.relevance ?? -1) - (a.relevance ?? -1);

/** Answers the Explore routes from the world; any other route is refused like the IPC policy refuses it. */
export function serveExplore(world: ExploreWorld, req: BridgeRequest): JsonResponse<unknown> {
  const { method, path } = req;
  const query = req.query ?? {};
  const body = typeof req.body === 'object' && req.body !== null ? req.body : {};
  const failure = world.failing[`${method} ${path}`];
  if (failure) { return { ok: false, ...failure }; }

  if (method === 'GET' && path === '/kb/explore/searches') { return ok({ items: world.searches, parallel_limit: world.parallelLimit }); }
  if (method === 'GET' && path === '/kb/explore/map') {
    const parent = typeof query.parent_id === 'string' ? query.parent_id : null;
    const trail: Array<KbArea> = [];
    for (let id = parent; id;) {
      const a = world.areas.find((x) => x.id === id);
      if (!a) { break; }
      trail.unshift(a);
      id = a.parent_id;
    }
    return ok<KbAreaMap>({
      parent_id: parent, breadcrumbs: trail, areas: world.areas.filter((a) => a.parent_id === parent), worth_closing: [],
      total_pages: 1432, total_sources: 93, unsorted_materials: world.unsorted, labelling: world.labelling,
    });
  }
  let m = /^\/kb\/explore\/areas\/([^/]+)\/materials$/.exec(path);
  if (method === 'GET' && m) { return ok({ materials: world.materials[m[1] ?? ''] ?? [], not_checked_count: 0, next_cursor: null }); }
  if (method === 'POST' && /^\/kb\/explore\/areas\/[^/]+\/opened$/.test(path)) { return ok(f.KbAcknowledged); }
  m = /^\/kb\/explore\/areas\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && m) {
    const [, id] = m;
    const area = world.areas.find((a) => a.id === id);
    if (!area) { return { ok: false, status: 404, detail: 'No such topic.' }; }
    Object.assign(area, body);
    return ok(area);
  }
  m = /^\/kb\/explore\/areas\/([^/]+)\/merge$/.exec(path);
  if (method === 'POST' && m) {
    const [, id] = m;
    const intoId = 'into_id' in body ? body.into_id : undefined;
    const into = world.areas.find((a) => a.id === intoId);
    if (!into) { return { ok: false, status: 404, detail: 'No such topic.' }; }
    world.areas = world.areas.filter((a) => a.id !== id).map((a) => (a.parent_id === id ? { ...a, parent_id: into.id } : a));
    return ok(into);
  }
  if (method === 'POST' && path === '/kb/explore/topics/sort') { return ok({ ...f.KbTopicLabelling, state: 'running', job_id: 'sort-1', done: 0, total: 93 }); }
  if (method === 'GET' && path === '/kb/settings/weekly-check') { return ok(world.weekly); }
  if (method === 'GET' && /^\/kb\/freshness\/weekly-checks\/[^/]+$/.test(path)) { return ok(world.weeklyCheck); }

  m = /^\/kb\/explore\/findings\/([^/]+)$/.exec(path);
  if (method === 'GET' && m) {
    const [, id] = m;
    const paper = world.findings.find((x) => x.id === id);
    return paper ? ok(paper) : { ok: false, status: 404, detail: 'No such paper.' };
  }
  if (method === 'GET' && path === '/kb/explore/findings') {
    const show = query.show ?? 'active';
    const wanted = (x: KbFinding) => (show === 'active' ? x.state === 'new' || x.state === 'seen' || x.state === 'importing' : x.state === show);
    const list = world.findings.filter((x) => (!query.run_id || x.run_id === query.run_id) && wanted(x) && !(query.free_only && x.access === 'paid'));
    if (query.run_id && (!query.sort || query.sort === 'for_you')) { list.sort(forYou); }
    return ok({ groups: [{ task_id: null, task_title: null, task_state: null, updated_at: null, findings: list }],
      origin_counts: query.run_id ? null : originCounts(list), covered_count: 0, next_cursor: null, checked_at: null, full_text_key_hint_count: 0 });
  }
  m = /^\/kb\/explore\/findings\/([^/]+)\/(seen|dismiss|restore|materials|discuss)$/.exec(path);
  if (method === 'POST' && m) {
    const [, id, action] = m;
    const finding = world.findings.find((x) => x.id === id);
    if (!finding) { return { ok: false, status: 404, detail: 'No such paper.' }; }
    if (action === 'seen' && finding.state === 'new') { finding.state = 'seen'; }
    if (action === 'dismiss') { finding.state = 'dismissed'; }
    if (action === 'restore') { finding.state = 'seen'; }
    const search = world.searches.find((s) => s.id === finding.run_id);
    if (search) { search.unseen = unseenOf(world, search.id); }
    if (action === 'materials') {
      finding.state = 'materials';
      finding.material_id = 'material-added';
      return ok({ finding_id: finding.id, material_id: 'material-added', content: 'abstract_only', to_wiki: false });
    }
    if (action === 'discuss') {
      finding.discuss_chat_id = 'chat-discuss';
      return ok({ finding_id: finding.id, chat_id: 'chat-discuss' });
    }
    return ok(finding);
  }

  m = /^\/kb\/explore\/searches\/([^/]+)\/name$/.exec(path);
  if (method === 'PUT' && m) {
    const [, id] = m;
    const search = world.searches.find((s) => s.id === id);
    if (!search) { return { ok: false, status: 404, detail: 'No such search.' }; }
    search.name = String('name' in body ? body.name : undefined);
    return ok(search);
  }
  m = /^\/kb\/explore\/searches\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && m) {
    const [, id] = m;
    world.searches = world.searches.filter((s) => s.id !== id);
    return ok(f.KbAcknowledged);
  }
  if (method === 'POST' && path === '/kb/explore/runs') {
    const supplied = 'origin' in body ? body.origin : null;
    let origin: KbFindingOrigin = { kind: 'search' };
    if (supplied !== null && supplied !== undefined) {
      if (typeof supplied !== 'object' || !('kind' in supplied) || supplied.kind !== 'wiki_gap'
        || !('page_id' in supplied) || typeof supplied.page_id !== 'string' || Object.keys(supplied).length !== 2) {
        return { ok: false, status: 422, detail: 'Only a wiki gap can be supplied as a search origin.' };
      }
      const page = world.pages.find(p => p.id === supplied.page_id);
      if (!page) { return { ok: false, status: 404, detail: 'No such wiki page.' }; }
      const gap = gapOrigin(page);
      if (!gap) { return { ok: false, status: 422, detail: 'This page has no gap to fill.' }; }
      origin = gap;
    }
    const areaId = 'area_id' in body && typeof body.area_id === 'string' ? body.area_id : null;
    const text = 'query' in body ? body.query : undefined;
    const area = world.areas.find((a) => a.id === areaId);
    let suffix = world.searches.length + 1;
    while (world.searches.some((s) => s.id === 'run-' + suffix)) { suffix++; }
    const search = searchFixture('run-' + suffix, String(text || area?.name || 'All your topics'), {
      area_id: areaId, query: String(text ?? ''), state: 'running', stage: 'collect', origin,
      found: 0, fit: 0, new: 0, no_text: 0, unseen: 0,
    });
    world.searches = [search, ...world.searches];
    return ok({ ...f.KbFunnelRun, id: search.id, state: search.state, stage: 'collect', area_id: search.area_id, query: search.query });
  }
  m = /^\/kb\/explore\/runs\/([^/]+)(?:\/(pause|continue|cancel))?$/.exec(path);
  if (m && ((method === 'GET' && !m[2]) || (method === 'POST' && m[2]))) {
    const search = world.searches.find((s) => s.id === m[1]);
    if (!search) { return { ok: false, status: 404, detail: 'No such search.' }; }
    if (m[2]) {
      if (m[2] === 'continue' && (search.state !== 'paused' || !search.checkpoint_id
        || !('checkpoint_id' in body) || body.checkpoint_id !== search.checkpoint_id
        || !('revision' in body) || body.revision !== search.checkpoint_revision)) {
        return { ok: false, status: 409, detail: 'The saved search has changed.' };
      }
      search.state = m[2] === 'pause' ? 'paused' : m[2] === 'cancel' ? 'cancelled' : 'running';
      search.stop_reason = m[2] === 'pause' ? 'user_pause' : m[2] === 'cancel' ? 'cancelled' : null;
      search.checkpoint_id = m[2] === 'pause' ? 'cp-' + search.id : null;
      search.checkpoint_revision = m[2] === 'pause' ? (search.checkpoint_revision ?? 0) + 1 : null;
    }
    return ok({ ...f.KbFunnelRun, id: search.id, query: search.query, area_id: search.area_id, state: search.state,
      owner: search.owner, task_id: null, stage: search.stage, stop_reason: search.stop_reason,
      counters: { checked: search.found, after_rules: search.after_rules ?? search.found, decided: search.decided ?? search.fit,
        on_topic: search.fit, novelty_checked: search.novelty_checked ?? search.new, new: search.new, covered: 0 },
      checkpoint: search.checkpoint_id && search.checkpoint_revision !== null ? {
        id: search.checkpoint_id, revision: search.checkpoint_revision, stage: search.stage, saved_at: search.updated_at,
        cursor: null, completed_ids: [], pending_ids: [],
      } : null });
  }
  return { ok: false, status: 0, detail: `method/path not allowed: ${method} ${path}` };
}

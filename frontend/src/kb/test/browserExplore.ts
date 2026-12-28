// Browser-only scenarios. Feed the same routes as the Explore component tests, with
// imported papers and discussions kept in the shell's own fake materials and chats.
import type { BridgeRequest, JsonResponse } from '../../api/bridge';
import type { KbFinding, KbFindingOrigin, KbFunnelCandidate, KbSearch } from '../../api/kb/types.gen';
import { contractFixtures as f } from '../api/fake/fixtures';
import { exploreWorld, findingFixture, gapOrigin, searchFixture, serveExplore } from './exploreFake';
import { serveFake } from './fakeKb';
import type { FakeWorld } from './fakeKb';

const ok = (data: unknown): JsonResponse<unknown> => ({ ok: true, status: 200, data: structuredClone(data) });

const done = (n: number) => ({
  state: 'done', stage: 'ready', stop_reason: 'completed', found: n, fit: n, new: n, unseen: n,
  after_rules: n, decided: n, novelty_checked: n, no_text: 0,
} as const);

export function browserExplore(library: FakeWorld) {
  const refs = library.pages.filter((page) => page.kind === 'concept').map(({ id, title }) => ({ page_id: id, title }));
  const fromChat = (id: string): KbFindingOrigin => {
    const chat = library.chats.find(c => c.id === id);
    return chat ? { kind: 'chat', chat_id: chat.id, chat_title: chat.title } : { kind: 'search' };
  };
  const gap = library.pages.map(gapOrigin).find(origin => origin !== null);
  const search = searchFixture('run-1', 'Classification', { query: 'Classification' });
  const weekly = searchFixture('run-2', 'Weekly check', { owner: 'weekly' });
  const chat = searchFixture('run-3', 'Entropy and loss', { origin: fromChat('c1'), query: 'Entropy and loss' });
  const wiki = searchFixture('run-4', gap?.page_title ?? 'Cross-entropy', {
    origin: gap ?? { kind: 'search' }, query: gap?.page_title ?? 'Cross-entropy',
  });
  const paused = searchFixture('run-5', 'Classifier confidence', {
    ...done(0), origin: fromChat('c4'), query: 'Classifier confidence', state: 'paused', stage: 'novelty',
    stop_reason: 'app_exit', checkpoint_id: 'checkpoint-chat', checkpoint_revision: 1, found: 1, fit: 1, after_rules: 1, decided: 1,
  });
  function paper(id: string, run: KbSearch, relevance: number | null, title: string, author: string, year: number,
    abstract: string, topic: string, links = 0) {
    return findingFixture(id, title, {
      run_id: run.id, origin: run.origin, relevance, channel: run.owner === 'weekly' ? 'continues' : 'search',
      read_url: 'https://example.org/' + id, wiki_refs: refs.slice(0, links), new_line: abstract, area_path: [topic],
      reason: topic, text_available: 'abstract_only', theses: [], cites_materials: [], shared_source_count: 0,
    }, {
      title, abstract, authors: [author], venue: topic, doi: null,
      publication: { ...f.KbScienceWork.publication, year, date: String(year), precision: 'year' },
    });
  }
  const findings = [
    paper('paper-1', search, 1, 'Calibration of neural classifiers', 'V. Lake', 2017,
      'A validation set can tune classifier confidence without changing its predictions.', 'Classification'),
    paper('paper-2', chat, .75, 'How entropy enters a loss function', 'E. Frost', 2006,
      'An example connects average code length to the loss on a training set.', 'Classification', 1),
    paper('paper-3', wiki, 1, 'Sparse predictions and cross-entropy', 'L. Bloom', 2023,
      'The authors compare losses when a model puts most of its mass on a few outcomes.', 'Classification', 2),
    paper('paper-4', weekly, .5, 'A coding view of uncertainty', 'R. Marsh', 1998,
      'Shorter codes for frequent symbols reduce average message length.', 'Information theory'),
    paper('paper-5', weekly, null, 'Measuring information in a noisy channel', 'I. Brook', 2012,
      'A channel experiment estimates how much uncertainty remains after decoding.', 'Information theory', 1),
    paper('paper-6', chat, .5, 'Entropy estimates for small samples', 'S. West', 2025,
      'A correction reduces bias when the sample has fewer observations than possible outcomes.', 'Information theory', 2),
    paper('paper-7', search, .75, 'A comparison of classification losses', 'N. Green', 2019,
      'A comparison of five losses on the same set of handwritten digits.', 'Classification', 1),
  ];
  const waiting = paper('paper-8', paused, 1, 'Confidence intervals for classifier accuracy', 'S. Finch', 2024,
    'A worked example demonstrates how uncertainty changes with the size of the validation set.', 'Classification');
  const world = exploreWorld({
    findings, pages: library.pages, searches: [search, chat, wiki, weekly, paused],
    weekly: { ...f.KbWeeklySettings, enabled: false, latest_check_id: null, candidates_waiting: 0 },
  });
  const candidates = new Map<string, Array<KbFunnelCandidate>>();
  const runPapers = new Map<string, Array<KbFinding>>();
  const collect = (search: KbSearch, list: Array<KbFinding>) => {
    runPapers.set(search.id, list);
    candidates.set(search.id, list.map((item) => ({
      candidate_id: item.id, work: item.work, outcome: 'new', reason: item.new_line ?? null, overridden: false,
    })));
  };
  for (const run of world.searches) {
    const list = findings.filter(item => item.run_id === run.id);
    collect(run, list);
    if (run !== paused) { Object.assign(run, done(list.length)); }
  }
  candidates.set(paused.id, [{ candidate_id: waiting.id, work: waiting.work, outcome: 'fits', reason: null, overridden: false }]);
  const missing = { ok: false, status: 404, detail: 'No such search or paper.' } as const;

  function importOrDiscuss(paper: KbFinding, discuss: boolean): JsonResponse<unknown> {
    if (!discuss && !paper.material_id) {
      const folder = library.folders.find((item) => item.id === 'fld-explore') ?? library.folders[0];
      if (!folder) { return missing; }
      const added = serveFake(library, { method: 'POST', path: '/kb/materials/text', body: {
        folder_id: folder.id, title: paper.work.title, text: paper.work.abstract ?? paper.read_url ?? paper.work.title,
      } });
      if (!added?.ok) { return added ?? missing; }
      const data = added.data;
      if (!data || typeof data !== 'object' || !('material' in data) || !data.material || typeof data.material !== 'object'
        || !('id' in data.material) || typeof data.material.id !== 'string') { return missing; }
      paper.material_id = data.material.id;
      paper.imported_content = 'abstract_only';
      paper.state = 'materials';
    }
    const link = { finding_id: paper.id, material_id: paper.material_id };
    if (!discuss) { return ok({ ...link, content: paper.imported_content, to_wiki: false }); }
    if (!library.chats.some((c) => c.id === paper.discuss_chat_id)) {
      const created = serveFake(library, { method: 'POST', path: '/kb/chats', body: { title: paper.work.title } });
      if (!created?.ok) { return created ?? missing; }
      const data = created.data;
      if (!data || typeof data !== 'object' || !('id' in data) || typeof data.id !== 'string') { return missing; }
      paper.discuss_chat_id = data.id;
    }
    return ok({ ...link, chat_id: paper.discuss_chat_id });
  }

  return (req: BridgeRequest): JsonResponse<unknown> | null => {
    const { method, path } = req;
    if (!path.startsWith('/kb/explore/') && path !== '/kb/settings/weekly-check') { return null; }
    world.pages = library.pages;
    for (const { origin } of world.searches) {
      if (origin.kind === 'chat') {
        origin.chat_title = library.chats.find(c => c.id === origin.chat_id)?.title ?? null;
      }
      if (origin.kind === 'wiki_gap' && origin.page_title) {
        const title = library.pages.find(p => p.id === origin.page_id)?.title ?? null;
        origin.note = title ? origin.note?.replace(`«${origin.page_title}»`, `«${title}»`) : null;
        origin.page_title = title;
      }
    }
    const action = /^\/kb\/explore\/findings\/([^/]+)\/(materials|discuss)$/.exec(path);
    if (action && method === 'POST') {
      const paper = world.findings.find((item) => item.id === action[1]);
      return paper ? importOrDiscuss(paper, action[2] === 'discuss') : missing;
    }
    if (path === '/kb/explore/jobs' && method === 'GET') {
      return ok({ jobs: world.searches.filter((s) => !req.query?.active || s.state === 'running' || s.state === 'queued').map((s) => ({
        id: s.id, title: s.name, state: s.state, owner: s.owner, stage: s.stage, budget: f.KbFunnelRun.budget,
        task_id: null, chat_id: s.origin.chat_id ?? null, area_id: s.area_id, updated_at: s.updated_at, stop_reason: s.stop_reason,
      })) });
    }
    const match = /^\/kb\/explore\/runs\/([^/]+)\/candidates(?:\/([^/]+)\/fits)?$/.exec(path);
    if (match) {
      const items = candidates.get(match[1] ?? '');
      if (!items) { return missing; }
      const outcome = req.query?.outcome;
      if (!match[2] && method === 'GET') {
        return ok({ items: items.filter((item) => !outcome || item.outcome === outcome), next_cursor: null });
      }
      if (match[2] && method === 'POST') {
        const item = items.find((candidate) => candidate.candidate_id === match[2]);
        if (!item) { return missing; }
        item.outcome = 'fits';
        item.overridden = true;
        return ok(item);
      }
    }
    if (method === 'GET' && path === '/kb/explore/findings' && typeof req.query?.run_id === 'string') {
      const runId = req.query.run_id;
      const run = world.searches.find(s => s.id === runId);
      if (!run) { return missing; }
      // One work can be reused without duplicating it in All. A reused verdict or override has no score.
      const list = (runPapers.get(runId) ?? []).map(item => ({
        ...item, run_id: runId, origin: run.origin,
        relevance: item.run_id !== runId || candidates.get(runId)?.some(c => c.candidate_id === item.id && c.overridden)
          ? null : item.relevance,
      }));
      return serveExplore({ ...world, findings: list }, req);
    }
    const answer = serveExplore(world, req);
    if (method === 'POST' && path === `/kb/explore/runs/${paused.id}/continue` && answer.ok) {
      if (!findings.includes(waiting)) { findings.push(waiting); }
      Object.assign(paused, done(1));
      collect(paused, [waiting]);
    }
    if (method === 'POST' && path === '/kb/explore/runs' && answer.ok) {
      const search = world.searches[0];
      if (!search) { return missing; }
      const terms = search.query.toLowerCase().split(/\s+/).filter(Boolean);
      const found = findings.filter((paper) => {
        const text = [paper.work.title, paper.work.venue, paper.work.abstract, 'Machine learning'].join(' ').toLowerCase();
        return (!search.area_id || search.area_id === 'ml') && terms.every((term) => text.includes(term));
      });
      const available = found.filter((paper) => paper.state !== 'dismissed' && !paper.material_id);
      Object.assign(search, done(available.length));
      collect(search, available);
    }
    if (method === 'GET' && path === '/kb/explore/searches') {
      for (const search of world.searches) {
        search.unseen = (runPapers.get(search.id) ?? []).filter((item) => item.state === 'new').length;
      }
      return ok({ items: world.searches, parallel_limit: world.parallelLimit });
    }
    return answer;
  };
}

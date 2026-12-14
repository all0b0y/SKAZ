// Browser-only scenarios. Feed the same routes as the Explore component tests, with
// imported papers and discussions kept in the shell's own fake materials and chats.
import type { BridgeRequest, JsonResponse } from '../../api/bridge';
import type { KbFinding, KbFunnelCandidate, KbSearch } from '../../api/kb/types.gen';
import { contractFixtures as f } from '../api/fake/fixtures';
import { exploreWorld, findingFixture, searchFixture, serveExplore } from './exploreFake';
import { serveFake } from './fakeKb';
import type { FakeWorld } from './fakeKb';

const papers: Array<[string, string, number, string, string]> = [
  ['Calibration of neural classifiers', 'V. Lake', 2017, 'A validation set can tune classifier confidence without changing its predictions.', 'Classification'],
  ['How entropy enters a loss function', 'E. Frost', 2006, 'An example connects average code length to the loss on a training set.', 'Classification'],
  ['Sparse predictions and cross-entropy', 'L. Bloom', 2023, 'The authors compare losses when a model puts most of its mass on a few outcomes.', 'Classification'],
  ['A coding view of uncertainty', 'R. Marsh', 1998, 'Shorter codes for frequent symbols reduce average message length.', 'Information theory'],
  ['Measuring information in a noisy channel', 'I. Brook', 2012, 'A channel experiment estimates how much uncertainty remains after decoding.', 'Information theory'],
  ['Entropy estimates for small samples', 'S. West', 2025, 'A correction reduces bias when the sample has fewer observations than possible outcomes.', 'Information theory'],
];

const done = (n: number) => ({
  state: 'done', stage: 'ready', stop_reason: 'completed', found: n, fit: n, new: n, unseen: n,
  after_rules: n, decided: n, novelty_checked: n, no_text: 0,
} as const);

export function browserExplore(library: FakeWorld) {
  const refs = library.pages.filter((page) => page.kind === 'concept').map(({ id, title }) => ({ page_id: id, title }));
  const topics = [...new Set(papers.map(([, , , , topic]) => topic))];
  const findings = papers.map(([title, author, year, abstract, topic], i) => {
    const id = 'paper-' + (i + 1);
    return findingFixture(id, title, {
      run_id: 'run-' + (topics.indexOf(topic) + 1), channel: i < 3 ? 'search' : 'continues',
      read_url: 'https://example.org/' + id, wiki_refs: refs.slice(0, i % 3), new_line: abstract,
      reason: topic, text_available: 'abstract_only', theses: [], cites_materials: [], shared_source_count: 0,
    }, {
      title, abstract, authors: [author], venue: topic, doi: null,
      publication: { ...f.KbScienceWork.publication, year, date: String(year), precision: 'year' },
    });
  });
  const world = exploreWorld({
    findings,
    searches: topics.map((topic, i) => searchFixture('run-' + (i + 1), topic, { query: topic, ...done(3) })),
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
  for (const search of world.searches) { collect(search, findings.filter((paper) => paper.run_id === search.id)); }
  const ok = (data: unknown): JsonResponse<unknown> => ({ ok: true, status: 200, data: structuredClone(data) });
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
    const action = /^\/kb\/explore\/findings\/([^/]+)\/(materials|discuss)$/.exec(path);
    if (action && method === 'POST') {
      const paper = world.findings.find((item) => item.id === action[1]);
      return paper ? importOrDiscuss(paper, action[2] === 'discuss') : missing;
    }
    if (path === '/kb/explore/jobs' && method === 'GET') {
      return ok({ jobs: world.searches.filter((s) => !req.query?.active || s.state === 'running' || s.state === 'queued').map((s) => ({
        id: s.id, title: s.name, state: s.state, owner: s.owner, stage: s.stage, budget: f.KbFunnelRun.budget,
        task_id: null, chat_id: null, area_id: s.area_id, updated_at: s.updated_at, stop_reason: s.stop_reason,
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
      const list = (runPapers.get(runId) ?? []).map((paper) => ({ ...paper, run_id: runId }));
      return serveExplore({ ...world, findings: list }, req);
    }
    const answer = serveExplore(world, req);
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

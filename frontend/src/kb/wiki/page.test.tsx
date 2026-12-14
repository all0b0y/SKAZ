import { describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import type { KbCitation, KbFreshnessMarks } from '../../api/kb/types.gen';
import { createFakeKb } from '../api/fake';
import { createFakeBridge, docWorld } from '../test/fakeBridge';
import { MarksClientsProvider } from '../material/marksClients';
import { OutdatedFootnote, PageFreshnessProvider } from '../material/OutdatedFootnote';
import { createServices, KbServicesProvider } from '../state/context';
import { MotionProvider } from '../ui';
import { block } from '../test/fakeKb';

async function openPage(id: string) {
  const r = renderKb({ world: docWorld() });
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => r.services.ui.getState().openDocument({ type: 'page', id }));
  const doc = await screen.findByRole('complementary', { name: 'Document' });
  return { ...r, doc };
}

function enclosing(el: Element, selector: string): HTMLElement {
  const match = el.closest<HTMLElement>(selector);
  if (!match) { throw new Error(`Expected an ancestor matching ${selector}`); }
  return match;
}

it('clears the previous freshness mark and ignores a late reply after switching pages', async () => {
  const fake = createFakeKb('footnote');
  const mark = (await fake.maintenance.page_marks('page-eval')).marks[0];
  const statement = mark?.affected_statements[0];
  if (!mark || !statement) { throw new Error('Expected a freshness mark and its statement fixture'); }
  const pending = new Map<string, (value: KbFreshnessMarks) => void>();
  const maintenance = {
    ...fake.maintenance,
    page_marks: (pageId: string) => new Promise<KbFreshnessMarks>((resolve) => { pending.set(pageId, resolve); }),
  };
  const services = createServices(createFakeBridge().bridge, null, { capture: null });
  const citation: KbCitation = {
    material_id: mark.material_id, seg: 1, available: true, material_title: 'Retrieval evaluation',
    start_ms: null, end_ms: null, page: null,
  };
  const page = (pageId: string) => (
    <KbServicesProvider services={services}>
      <MotionProvider>
        <MarksClientsProvider clients={{ maintenance }}>
          <PageFreshnessProvider pageId={pageId}>
            <OutdatedFootnote pageId={pageId} blockId="block-1" citations={[citation]} />
          </PageFreshnessProvider>
        </MarksClientsProvider>
      </MotionProvider>
    </KbServicesProvider>
  );
  const publish = async (requestId: string, affectedPage: string, reason: string) => {
    const resolve = pending.get(requestId);
    if (!resolve) { throw new Error(`Expected a pending freshness request for ${requestId}`); }
    await act(async () => {
      resolve({
        marks: [{ ...mark, reason, affected_statements: [{ ...statement, page_id: affectedPage, block_id: 'block-1' }] }],
        last_link_check: null,
      });
    });
  };

  const { rerender } = render(page('first'));
  await publish('first', 'first', 'First page mark');
  expect(screen.getByRole('button', { name: /First page mark/ })).toBeVisible();
  rerender(page('pending'));
  expect(screen.queryByRole('button', { name: /First page mark/ })).toBeNull();
  rerender(page('current'));
  await publish('pending', 'current', 'Stale page mark');
  expect(screen.queryByRole('button', { name: /Stale page mark/ })).toBeNull();
  await publish('current', 'current', 'Current page mark');
  expect(screen.getByRole('button', { name: /Current page mark/ })).toBeVisible();
});

describe('Wiki page (v7–v8, decisions 20–22)', () => {
  it('shows type, title, folder tags, meta and sections with statement labels of their own shape', async () => {
    const { doc } = await openPage('p-entropy');
    expect(await within(doc).findByRole('heading', { level: 2, name: 'Entropy' })).toBeInTheDocument();
    expect(within(doc).getByText('Concept')).toBeInTheDocument();
    for (const name of ['Physics', 'Information theory', 'Machine learning']) {
      expect(within(doc).getByText(name)).toBeInTheDocument();
    }
    expect(within(doc).getByText(/3 folders · 3 sources · updated/)).toBeInTheDocument();
    for (const label of ['From sources', 'Connection — agent inference', 'Edited by you']) {
      expect(within(doc).getAllByText(label).length).toBeGreaterThan(0);
    }
    // Keep the marker beside the heading and avoid repeating a kind the title already names.
    const notes = within(doc).getByRole('button', { name: 'My notes' });
    expect(notes.closest('h3')!.querySelector('svg, [data-icon], .kb-ham')).toBeNull();
    expect(notes.closest('.kb-psec__head')!.querySelector('[data-icon="pencil"]')).not.toBeNull();
    expect(notes.closest('section')!.querySelector('[data-claim="user_note"]')).toBeNull();
    // Labels are not colour only: each carries its own marker for its kind.
    expect(doc.querySelector('[data-claim="connection"] [data-icon="graph"]')).not.toBeNull();
    // Citation wikilinks are not printed as text: the source is a footnote number (v42 A).
    expect(within(doc).queryByText(/\[\[Materials/)).not.toBeInTheDocument();
    expect(doc.querySelector('.kb-block__cites .kb-chip')).toBeNull();
    const marks = Array.from(doc.querySelectorAll('.kb-block__cites .kb-cn'));
    expect(marks.map((m) => m.getAttribute('aria-label'))).toEqual(['Source 1: Lecture 8 — entropy', 'Source 2: Textbook', 'Source 3: Lecture 5']);
    // The page ends with its sources, each once.
    const sources = within(doc).getByRole('group', { name: 'Sources' });
    expect(within(sources).getAllByRole('button').map((b) => b.textContent)).toEqual(['1Lecture 8 — entropy', '2Textbook', '3Lecture 5']);
    // Related and Mentioned in.
    expect(within(doc).getByRole('heading', { name: 'Related' })).toBeInTheDocument();
    expect(within(doc).getByRole('heading', { name: 'Mentioned in' })).toBeInTheDocument();
  });

  it('collapses a section and opens it again', async () => {
    const user = userEvent.setup();
    const { doc } = await openPage('p-entropy');
    const toggle = await within(doc).findByRole('button', { name: /In materials/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(doc).queryByText(/A measure of disorder/)).not.toBeInTheDocument();
    await user.click(toggle);
    expect(within(doc).getByText(/A measure of disorder/)).toBeInTheDocument();
  });

  it('a source number opens the material at that fragment with exactly the checked quote marked', async () => {
    const user = userEvent.setup();
    const { doc, fake } = await openPage('p-entropy');
    await user.click((await within(doc).findAllByRole('button', { name: 'Source 1: Lecture 8 — entropy' }))[0]!);
    const pop = await screen.findByRole('dialog', { name: 'Lecture 8 — entropy' });
    expect(within(pop).getByText('S equals k times the log of W')).toBeInTheDocument();
    await user.click(within(pop).getByRole('button', { name: 'Open at quote, 08:12' }));
    expect(await within(doc).findByRole('heading', { level: 2, name: 'Lecture 8 — entropy' })).toBeInTheDocument();
    const mark = await waitFor(() => {
      const el = doc.querySelector('mark.kb-quote');
      if (!el) {
        throw new Error('no quote yet');
      }
      return el;
    });
    expect(mark.textContent).toBe('S equals k times the log of W');
    expect(mark.closest('[data-seg]')).toHaveAttribute('data-seg', '1');
    expect(fake.calls).toContainEqual(expect.objectContaining({
      method: 'GET', path: '/kb/materials/m-lec8/passage', query: { seg: 1 },
    }));
    expect(fake.calls).not.toContainEqual(expect.objectContaining({ method: 'GET', path: '/kb/materials/m-lec8' }));
    expect(within(doc).queryByText(/Итак, Больцман/)).not.toBeInTheDocument();

    await user.click(within(doc).getByRole('button', { name: 'Open full material' }));
    // The full transcript also opens in the original language and keeps the exact selection.
    expect(await within(doc).findByRole('radio', { name: 'Original' })).toHaveAttribute('aria-checked', 'true');
    expect(doc.querySelector('mark.kb-quote')?.textContent).toBe('S equals k times the log of W');
    // Back to the page that was being read (QA C20): the button, and ⌘[.
    await user.click(within(doc).getByRole('button', { name: 'Back' }));
    expect(await within(doc).findByRole('heading', { level: 2, name: 'Entropy' })).toBeInTheDocument();
    expect(within(doc).queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    await user.click((await within(doc).findAllByRole('button', { name: 'Source 1: Lecture 8 — entropy' }))[0]!);
    await user.click(within(await screen.findByRole('dialog', { name: 'Lecture 8 — entropy' })).getByRole('button', { name: 'Open at quote, 08:12' }));
    expect(await within(doc).findByRole('heading', { level: 2, name: 'Lecture 8 — entropy' })).toBeInTheDocument();
    await user.keyboard('{Meta>}[[{/Meta}');
    expect(await within(doc).findByRole('heading', { level: 2, name: 'Entropy' })).toBeInTheDocument();
  });

  it('✎ makes an agent block yours ("Edited by you"); re-check asks the agent', async () => {
    const user = userEvent.setup();
    const { doc, fake } = await openPage('p-entropy');
    const block = enclosing((await within(doc).findByText(/Boltzmann’s and Shannon’s formulas/)), '[data-block-id]');
    await user.click(within(block).getByRole('button', { name: 'Edit block' }));
    const box = within(block).getByRole('textbox', { name: 'Block text' });
    expect(within(block).getByText(/becomes yours/)).toBeInTheDocument();
    await user.clear(box);
    await user.type(box, 'Both formulas share one form.');
    await user.click(within(block).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(within(block).getByText('Edited by you')).toBeInTheDocument());
    expect(fake.calls.some((c) => c.method === 'PUT' && c.path === '/kb/wiki/pages/p-entropy/blocks/b5')).toBe(true);
    await user.click(within(block).getByRole('button', { name: /Ask the agent to re-check/ }));
    await waitFor(() => expect(fake.calls.some((c) => c.path === '/kb/wiki/pages/p-entropy/blocks/b5/recheck')).toBe(true));
  });

  it('a re-check that fails says why next to the block, with the way to Settings (QA C3)', async () => {
    const user = userEvent.setup();
    const { doc, fake, services } = await openPage('p-entropy');
    const block = enclosing((await within(doc).findByText(/The logarithm makes the entropy/)), '[data-block-id]');
    // The agent isn't installed: the job the backend starts fails at once with that reason.
    const post = fake.requestMock.getMockImplementation()!;
    fake.requestMock.mockImplementation(async (req) => {
      const answer = await post(req);
      if (req.path.endsWith('/recheck') && answer.ok) {
        const data = answer.data;
    if (!data || typeof data !== 'object' || !('id' in data)) { throw new Error('Missing wiki job ID'); }
    const job = fake.world.jobs.find((j) => j.id === data.id)!;
        Object.assign(job, { state: 'failed', step: null, error: 'The agent couldn’t start: Codex is not installed.', error_code: 'AGENT_UNAVAILABLE' });
      }
      return answer;
    });
    await user.click(within(block).getByRole('button', { name: /Ask the agent to re-check/ }));
    const alert = await within(block).findByRole('alert', {}, { timeout: 4000 });
    expect(alert).toHaveTextContent('Couldn’t re-check against sources. The agent couldn’t start: Codex is not installed.');
    await user.click(within(alert).getByRole('button', { name: 'Open Accounts & keys' }));
    expect(services.ui.getState().settingsOpen).toBe(true);
    expect(services.ui.getState().settingsSection).toBe('conn');
  });

  it('wikilinks in block text open the page or the material; editing shows readable text (QA C1, C2, C4)', async () => {
    const user = userEvent.setup();
    const world = docWorld();
    const entropy = world.pages.find((p) => p.id === 'p-entropy')!;
    entropy.blocks.push(block('b8', 'connection', 'In folders',
      'Physics: [[Materials/Physics/Lecture 7 — the second law/Lecture 7 — the second law|Lecture 7 — the second law]]; see [[Wiki/Concepts/Second law|Second law]].'));
    entropy.blocks.at(-1)!.links = [
      { target: 'Materials/Physics/Lecture 7 — the second law/Lecture 7 — the second law', page: null, material_id: 'm-lec7' },
      { target: 'Wiki/Concepts/Second law', page: { id: 'g-second', kind: 'concept', title: 'Second law' }, material_id: null },
    ];
    const r = renderKb({ world });
    await screen.findByRole('navigation', { name: 'Sections' });
    act(() => r.services.ui.getState().openDocument({ type: 'page', id: 'p-entropy' }));
    const doc = await screen.findByRole('complementary', { name: 'Document' });
    const row = enclosing((await within(doc).findByText(/Physics:/)), '[data-block-id]');
    expect(row).toHaveTextContent('Physics: Lecture 7 — the second law; see Second law.');
    expect(row).not.toHaveTextContent('[[');
    // The editor shows what the reader sees, not the raw links (the backend puts them back).
    await user.click(within(row).getByRole('button', { name: 'Edit block' }));
    expect(within(row).getByRole('textbox', { name: 'Block text' })).toHaveValue('Physics: Lecture 7 — the second law; see Second law.');
    await user.click(within(row).getByRole('button', { name: 'Cancel' }));
    await user.click(within(row).getByRole('button', { name: 'Second law' }));
    expect(await within(doc).findByRole('heading', { level: 2, name: 'Second law' })).toBeInTheDocument();
    act(() => r.services.ui.getState().openDocument({ type: 'page', id: 'p-entropy' }));
    const again = enclosing((await within(doc).findByText(/Physics:/)), '[data-block-id]');
    await user.click(within(again).getByRole('button', { name: 'Lecture 7 — the second law' }));
    expect(await within(doc).findByRole('heading', { level: 2, name: 'Lecture 7 — the second law' })).toBeInTheDocument();
  });

  it('navigation lists carry no statement label and no ✎; a folder overview chip has the folder icon (QA C10, C12)', async () => {
    const world = docWorld();
    const entropy = world.pages.find((p) => p.id === 'p-entropy')!;
    entropy.blocks.push(block('c-related', 'connection', 'Related', '[[Wiki/Concepts/Second law|Second law]], [[Wiki/Concepts/Microstate|Microstate]]'));
    entropy.related.push({ id: 'p-folder-phys', kind: 'folder', title: 'Physics' });
    const r = renderKb({ world });
    await screen.findByRole('navigation', { name: 'Sections' });
    act(() => r.services.ui.getState().openDocument({ type: 'page', id: 'p-entropy' }));
    const doc = await screen.findByRole('complementary', { name: 'Document' });
    const nav = enclosing((await within(doc).findByText(/Second law, Microstate/)), 'section');
    expect(within(nav).queryByText('Connection — agent inference')).not.toBeInTheDocument();
    expect(within(nav).queryByRole('button', { name: 'Edit block' })).not.toBeInTheDocument();
    const folderChip = within(doc).getAllByRole('button', { name: 'Wiki page: Physics' }).at(-1)!;
    expect(folderChip.querySelector('[data-icon="folder"]')).not.toBeNull();
  });

  it('[feature:wiki.history] filters revisions by author and undoes the note without changing the page', async () => {
    const user = userEvent.setup();
    const { doc, fake } = await openPage('p-entropy');
    await user.click(await within(doc).findByRole('button', { name: 'My note' }));
    await user.type(within(doc).getByRole('textbox', { name: 'Block text' }), 'Look up the replication');
    await user.click(within(doc).getByRole('button', { name: 'Save' }));
    expect(await within(doc).findByText('Look up the replication')).toBeVisible();
    await user.click(within(doc).getByRole('button', { name: 'History' }));
    const modal = within(await screen.findByRole('dialog', { name: 'History of Entropy' }));
    expect(await modal.findAllByRole('option')).toHaveLength(2);
    await user.click(modal.getByRole('radio', { name: 'Agent' }));
    expect(modal.getAllByRole('option')).toHaveLength(1);
    expect(modal.getByRole('option')).toHaveTextContent('Page created');
    await user.click(modal.getByRole('radio', { name: 'You' }));
    expect(modal.getByText('Look up the replication').tagName).toBe('INS');
    await user.click(modal.getByRole('button', { name: 'Restore the version before this' }));
    await waitFor(() => expect(within(doc).queryByText('Look up the replication')).toBeNull());
    expect(within(doc).getByText(/A measure of disorder/)).toBeVisible();
    expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/kb/wiki/pages/p-entropy/history/1/restore')).toBe(true);
  });

  it('“My note” adds your own note; your note can be deleted', async () => {
    const user = userEvent.setup();
    const { doc, fake } = await openPage('p-entropy');
    await user.click(await within(doc).findByRole('button', { name: 'My note' }));
    await user.type(within(doc).getByRole('textbox', { name: 'Block text' }), 'Ask about this at the seminar.');
    await user.click(within(doc).getByRole('button', { name: 'Save' }));
    expect(await within(doc).findByText('Ask about this at the seminar.')).toBeInTheDocument();
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/kb/wiki/pages/p-entropy/blocks')?.body).toEqual({ text: 'Ask about this at the seminar.' });
    const note = enclosing(within(doc).getByText('Ask about this at the seminar.'), '[data-block-id]');
    await user.click(within(note).getByRole('button', { name: 'Delete note' }));
    await waitFor(() => expect(within(doc).queryByText('Ask about this at the seminar.')).not.toBeInTheDocument());
  });

  it('a connection SKAZ wrote can be deleted after a short confirmation; other agent blocks can’t', async () => {
    const user = userEvent.setup();
    const world = docWorld();
    const entropy = world.pages.find((p) => p.id === 'p-entropy')!;
    entropy.blocks.push(block('c-link-g-ce', 'connection', 'Connections (agent inference)', 'Cross-entropy measures the same uncertainty for a model’s errors.'));
    const r = renderKb({ world });
    await screen.findByRole('navigation', { name: 'Sections' });
    act(() => r.services.ui.getState().openDocument({ type: 'page', id: 'p-entropy' }));
    const doc = await screen.findByRole('complementary', { name: 'Document' });
    const link = enclosing((await within(doc).findByText(/for a model’s errors/)), '[data-block-id]');
    // Agent statements and connections the agent wrote into the text stay non-deletable.
    for (const text of [/Boltzmann’s and Shannon’s formulas/, /A measure of disorder/, /The logarithm makes the entropy/]) {
      const other = enclosing(within(doc).getByText(text), '[data-block-id]');
      expect(within(other).queryByRole('button', { name: /^Delete/ })).not.toBeInTheDocument();
    }
    // Cancel changes nothing.
    await user.click(within(link).getByRole('button', { name: 'Delete connection' }));
    let confirm = await screen.findByRole('dialog', { name: 'Delete this connection?' });
    expect(within(confirm).getByText('SKAZ won’t suggest it again.')).toBeInTheDocument();
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(r.fake.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(within(doc).getByText(/for a model’s errors/)).toBeInTheDocument();
    // Delete removes it and the page shows what the backend returned.
    await user.click(within(link).getByRole('button', { name: 'Delete connection' }));
    confirm = await screen.findByRole('dialog', { name: 'Delete this connection?' });
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(within(doc).queryByText(/for a model’s errors/)).not.toBeInTheDocument());
    expect(screen.queryByRole('dialog', { name: 'Delete this connection?' })).not.toBeInTheDocument();
    expect(r.fake.calls.some((c) => c.method === 'DELETE' && c.path === '/kb/wiki/pages/p-entropy/blocks/c-link-g-ce')).toBe(true);
  });

  it('an analysis says it is not a source; Related chips open other pages', async () => {
    const user = userEvent.setup();
    const { doc } = await openPage('p-entropy');
    await user.click((await within(doc).findAllByRole('button', { name: 'Wiki page: Entropy across all folders' }))[0]!);
    expect(await within(doc).findByRole('heading', { level: 2, name: 'Entropy across all folders' })).toBeInTheDocument();
    expect(within(doc).getByRole('note')).toHaveTextContent('Not a source');
    expect(within(doc).getByText('Analysis')).toBeInTheDocument();
  });

  it('the side panel Wiki lists sections with counts and opens a page', async () => {
    const user = userEvent.setup();
    renderKb({ world: docWorld(), prefs: { section: 'wiki' } });
    const side = await screen.findByRole('region', { name: 'Wiki' });
    const concepts = await within(side).findByRole('button', { name: /Concepts/ });
    expect(concepts).toHaveTextContent('22');
    // Sections fold in place (decision 24 «Wiki»): Concepts is open, its pages are right there.
    expect(concepts).toHaveAttribute('aria-expanded', 'true');
    await user.click(within(side).getByRole('button', { name: 'Entropy' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Entropy' })).toBeInTheDocument();
    expect(within(side).getByRole('heading', { name: 'Recently opened' })).toBeInTheDocument();
  });
});

it('[feature:wiki.note] edits my note below the sources, cancelling or saving without touching the page', async () => {
  const user = userEvent.setup();
  const { doc, fake } = await openPage('p-entropy');
  const edit = await within(doc).findByRole('button', { name: 'Edit my note' });
  await user.click(edit);
  const box = within(doc).getByRole('textbox', { name: 'My note' });
  expect(box).toHaveFocus();
  expect(box).toHaveValue('The physics exam asks for the derivation through microstates — revise lecture 7.');
  const sources = within(doc).getByRole('group', { name: 'Sources' });
  expect(sources.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await user.clear(box);
  await user.keyboard('Different{Escape}');
  expect(within(doc).getByText(/The physics exam asks/)).toBeVisible();
  expect(fake.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  await user.click(edit);
  const next = within(doc).getByRole('textbox', { name: 'My note' });
  await user.clear(next);
  await user.keyboard('Ask in the seminar.{Control>}{Enter}{/Control}');
  expect(await within(doc).findByText('Ask in the seminar.')).toBeVisible();
  expect(within(doc).getByText(/A measure of disorder/)).toBeVisible();
  expect(fake.calls.filter((c) => c.method === 'PUT').map((c) => c.path)).toEqual(['/kb/wiki/pages/p-entropy/blocks/b7']);
});

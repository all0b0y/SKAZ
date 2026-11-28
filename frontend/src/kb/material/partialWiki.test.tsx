import { describe, expect, it } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { KbPartialWiki } from '../../api/kb/types.gen';
import { docWorld } from '../test/fixtures';
import { materialWiki } from '../test/fakeKb';
import { renderKb } from '../test/renderKb';

const reason = 'This run was too long for the model’s context window.';
const title = 'Incomplete Wiki result';
const statement = 'Cross-entropy is the classifier loss.';
const quote = 'The loss we minimise for a classifier is cross-entropy.';
const verified: KbPartialWiki = { blocks: [{ id: 'verified', kind: 'from_source', section: 'Classification', text: statement,
  citations: [{ material_id: 'm-l5', material_title: 'Lecture 5 — ML', available: true, seg: 1, start_ms: 44_000, end_ms: 81_000, page: null, quote }],
}] };

async function openInterrupted({ partial, oldPage = false, retry = false }: { partial: KbPartialWiki | null; oldPage?: boolean; retry?: boolean }) {
  const world = docWorld();
  const job = world.jobs.find((j) => j.id === 'j-l5')!;
  Object.assign(job, { kind: 'ingest', state: 'failed', step: 'concepts', error: reason, error_code: 'CONTEXT_LIMIT',
    engine_pause: null, can_retry: retry, partial_wiki: partial });
  const material = world.materials.find((m) => m.id === 'm-l5')!;
  material.wiki = materialWiki(oldPage ? 'in_wiki' : 'failed', { job_id: job.id, error: reason, error_code: 'CONTEXT_LIMIT',
    concept_count: Number(oldPage), note_page_id: oldPage ? 'p-note8' : null });
  material.wiki_state = material.wiki.state;
  const app = renderKb({ world, prefs: { section: 'materials' } });
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => app.services.ui.getState().openDocument({ type: 'material', id: material.id }));
  const doc = await screen.findByRole('complementary', { name: 'Document' });
  const processing = await within(doc).findByLabelText('Processing');
  return { ...app, doc, processing };
}

describe('A model context limit stops a Wiki run', () => {
  it('shows only the context-limit status when no block was verified, even if a retry is allowed', async () => {
    const user = userEvent.setup();
    const { doc, processing, fake } = await openInterrupted({ partial: null, retry: true });
    expect(within(processing).getByText('Wiki stopped: model context limit')).toBeVisible();
    expect(within(processing).getByText(reason)).toBeVisible();
    expect(within(doc).queryByRole('region', { name: title })).not.toBeInTheDocument();
    expect(within(processing).queryByRole('button', { name: /Continue/ })).not.toBeInTheDocument();
    await user.click(within(processing).getByRole('button', { name: /^Try again$/ }));
    expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/materials/m-l5/ingest' }));
  });

  it('keeps a finished Wiki accessible and shows verified text and a working source separately', async () => {
    const user = userEvent.setup();
    const { doc, processing, fake } = await openInterrupted({ partial: verified, oldPage: true });
    expect(within(processing).getByText(reason)).toBeVisible();
    expect(within(processing).queryByRole('button', { name: /Try again|Continue/ })).not.toBeInTheDocument();
    const preview = within(doc).getByRole('region', { name: title });
    expect(within(preview).getByText(statement)).toBeVisible();
    expect(within(preview).getByText(/may not have been processed/)).toBeVisible();
    await user.click(within(preview).getByRole('button', { name: 'Source 1: Lecture 5 — ML' }));
    const source = await screen.findByRole('dialog', { name: 'Lecture 5 — ML' });
    expect(within(source).getByText(quote)).toBeVisible();
    await user.keyboard('{Escape}');
    const published = fake.world.pages.find((p) => p.id === 'p-note8');
    expect(published?.blocks.some((block) => block.text === statement)).toBe(false);
    await user.click(within(doc).getByRole('button', { name: 'Open the notes' }));
    expect(await within(doc).findByRole('heading', { name: 'Notes: Lecture 8 — entropy' })).toBeVisible();
    expect(within(doc).queryByRole('region', { name: title })).not.toBeInTheDocument();
    expect(fake.calls.filter((call) => call.method !== 'GET' && /\/wiki\/|\/ingest$|\/jobs\//.test(call.path))).toEqual([]);
  });

  it('does not keep showing the interrupted run’s result after an explicit retry starts a new run', async () => {
    const user = userEvent.setup();
    const { doc, processing, fake } = await openInterrupted({ partial: verified, retry: true });
    expect(within(doc).getByRole('region', { name: title })).toBeVisible();
    await user.click(within(processing).getByRole('button', { name: /^Try again$/ }));
    expect(await within(processing).findByText('Checking recognition')).toBeVisible();
    expect(within(doc).queryByRole('region', { name: title })).not.toBeInTheDocument();
    expect(within(processing).queryByText(reason)).not.toBeInTheDocument();
    expect(fake.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/ingest'))).toHaveLength(1);
  });
});

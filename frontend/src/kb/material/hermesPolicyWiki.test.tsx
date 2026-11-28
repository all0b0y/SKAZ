import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { materialWiki } from '../test/fakeKb';
import { docWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

it.each(['failed', 'in_wiki'] as const)('explains a refused Wiki run (%s) with a link to the model setting', async (state) => {
  const user = userEvent.setup();
  const world = docWorld();
  const material = world.materials.find((m) => m.id === 'm-l5')!;
  const job = world.jobs.find((j) => j.id === 'j-l5')!;
  const error = 'This version of Hermes can’t exclude disabled providers. Your request wasn’t sent.';
  const error_code = 'HERMES_FALLBACK_POLICY_UNAVAILABLE';
  Object.assign(job, { kind: 'ingest', state: 'failed', error, error_code, can_retry: true, engine_pause: null, partial_wiki: null });
  material.wiki = materialWiki(state, { job_id: job.id, error, error_code,
    concept_count: state === 'in_wiki' ? 1 : 0, note_page_id: state === 'in_wiki' ? 'p-note8' : null });
  material.wiki_state = state;
  const { fake, services } = renderKb({ world, prefs: { section: 'materials' } });
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => services.ui.getState().openDocument({ type: 'material', id: material.id }));
  const doc = within(await screen.findByRole('complementary', { name: 'Document' }));
  const processing = within(await doc.findByLabelText('Processing'));
  expect(await processing.findByText(error)).toBeVisible();
  if (state === 'in_wiki') { expect(processing.getByRole('button', { name: /concept in wiki/ })).toBeVisible(); }
  expect(doc.queryByRole('region', { name: 'Incomplete Wiki result' })).not.toBeInTheDocument();
  await user.click(processing.getByRole('button', { name: 'Choose a Wiki model' }));
  const settings = within(await screen.findByRole('dialog', { name: 'Settings' }));
  expect(await settings.findByRole('group', { name: 'Wiki model' })).toBeVisible();
  expect(fake.calls.some((call) => call.method === 'POST' && call.path.endsWith('/ingest'))).toBe(false);
});

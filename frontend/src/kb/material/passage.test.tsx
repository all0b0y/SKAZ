import { act, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import userEvent from '@testing-library/user-event';
import { baseWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

it('opens a quoted segment directly without requesting the full recording', async () => {
  const world = baseWorld();
  const m = world.materials.find((v) => v.fragments.length && v.kind === 'recording')!;
  const src = m.fragments[0]!;
  m.fragments = Array.from({length: 240}, (_, i) => ({ ...src, id: `seg-${i+1}`, seg: i+1, text: `Measured turn ${i+1}`, start_ms:i*1000 }));
  m.fragment_count = m.fragments.length;
  const { fake, services } = renderKb({world});
  act(() => services.ui.getState().openDocument({type:'material', id:m.id, seg: 237, quote:'turn 237'}));
  const doc = within(await screen.findByRole('complementary',{name:'Document'}));
  await doc.findByText('turn 237', {selector:'mark'});
  expect(fake.calls.some((c) => c.path === `/kb/materials/${m.id}` && c.method === 'GET')).toBe(false);
  expect(doc.queryByText('Measured turn 1')).toBeNull();
  await userEvent.click(doc.getByRole('button', {name:'Open full material'}));
  await doc.findByText('Measured turn 1');
  expect(fake.calls.some((c) => c.path === `/kb/materials/${m.id}` && c.method === 'GET')).toBe(true);
});

it('does not open a same-named source from a different library or offer its contents', async () => {
  const { fake, services } = renderKb({ world: baseWorld() });
  const m = fake.world.materials.find((row) => row.fragments.length)!;
  act(() => services.ui.getState().openDocument({ type: 'material', id: m.id, seg: 1, libraryId: 'lib-other' }));
  const doc = within(await screen.findByRole('complementary', { name: 'Document' }));
  await doc.findByText('Open the library that contains this citation.');
  expect(doc.queryByRole('heading', { name: m.title })).toBeNull();
  expect(doc.queryByRole('button', { name: 'Open full material' })).toBeNull();
  expect(fake.calls.some((call) => call.path === `/kb/materials/${m.id}`)).toBe(false);
});

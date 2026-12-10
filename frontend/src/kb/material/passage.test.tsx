import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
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
  expect(fake.calls.filter((c) => c.method === 'GET' && c.path === `/kb/materials/${m.id}/passage`))
    .toHaveLength(1);
  expect(doc.getByText('Measured turn 235')).toBeVisible();
  expect(doc.queryByText('Measured turn 234')).toBeNull();
  await userEvent.click(doc.getByRole('button', { name: 'Open full material' }));
  expect(await doc.findByText('Measured turn 1')).toBeVisible();
  expect(fake.calls.filter((c) => c.method === 'GET' && c.path === `/kb/materials/${m.id}`)).toHaveLength(1);
});

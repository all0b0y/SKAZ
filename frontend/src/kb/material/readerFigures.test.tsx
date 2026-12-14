// The material-wide list is shared even though each rendered page has its own image.
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderKb } from '../test/renderKb';
import { docWorld } from '../test/fakeBridge';

it('[feature:media.figures] the paper reader asks for the figure list once per material, not on every page turn', async () => {
  const user = userEvent.setup();
  const world = docWorld();
  const m = world.materials.find((item) => item.id === 'm-tb')!;
  m.origin = { type: 'file', file_name: 'book.pdf', url: null, display_format: 'document' };
  m.fragments.forEach((f) => { f.page = f.page === 30 ? 1 : 2; });
  world.paperPages = { 'm-tb': [1, 2].map((page) => ({ page, image: 'data:image/webp;base64,UklGRg==', width: 600, height: 840 })) };
  const { services, fake } = renderKb({ world });
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => services.ui.getState().openDocument({ type: 'material', id: 'm-tb' }));
  const doc = within(await screen.findByRole('complementary', { name: 'Document' }));
  await user.click(await doc.findByRole('radio', { name: 'Paper' }));

  let page = (await doc.findByRole('img', { name: /^Page [12]$/ })).getAttribute('alt');
  for (let turn = 0; turn < 3; turn += 1) {
    const next = page === 'Page 1' ? 'Page 2' : 'Page 1';
    await user.click(doc.getByRole('button', { name: page === 'Page 1' ? 'Next page' : 'Previous page' }));
    expect(await doc.findByRole('img', { name: next })).toBeVisible();
    page = next;
  }
  const lists = fake.calls.filter((req) => req.method === 'GET' && req.path === '/kb/materials/m-tb/figures');
  expect(lists.length).toBeGreaterThan(0);

  expect(lists).toHaveLength(1);
});

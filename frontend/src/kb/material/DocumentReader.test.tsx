import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderKb, storedPrefs } from '../test/renderKb';
import { docWorld } from '../test/fakeBridge';

async function openDocument(slides: boolean) {
  const world = docWorld();
  const m = world.materials.find((item) => item.id === 'm-tb')!;
  m.origin = { type: 'file', file_name: slides ? 'slides.pptx' : 'book.pdf', url: null, display_format: 'document' };
  const image = 'data:image/webp;base64,UklGRg==';
  m.fragments.forEach((f) => { f.page = f.page === 30 ? 1 : 2; });
  world.paperPages = { 'm-tb': [1, 2].map((page) => ({ page, image, width: 600, height: 840 })) };
  world.presentations = { 'm-tb': { source: 'pptx', slides: [1, 2].map((n) => ({
    n, title: 'Heading ' + n, image, text: 'Words ' + n, notes: 'Present ' + n,
  })) } };
  const r = renderKb({ world });
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => r.services.ui.getState().openDocument({ type: 'material', id: 'm-tb' }));
  return within(await screen.findByRole('complementary', { name: 'Document' }));
}

it('[feature:reader.view] turns the book page, changes type and opens that paper page at the chosen zoom', async () => {
  const user = userEvent.setup();
  const doc = await openDocument(false);
  await user.click(await doc.findByRole('button', { name: 'Next page' }));
  expect(doc.getByText(/Entropy is the average/)).toBeVisible();
  await user.click(doc.getByText('Aa'));
  await user.click(doc.getByRole('button', { name: 'Larger' }));
  expect(storedPrefs().readerSize).toBe(19);
  await user.click(doc.getByRole('radio', { name: 'Paper' }));
  expect(await doc.findByRole('img', { name: 'Page 2' })).toBeVisible();
  await user.click(doc.getByRole('button', { name: 'Zoom in' }));
  expect(storedPrefs().readerZoom).toBe(110);
});

it('[feature:media.slides] follows thumbnails with selectable slide text and speaker notes', async () => {
  const doc = await openDocument(true);
  await userEvent.click(await doc.findByRole('button', { name: 'Slide 2' }));
  expect(doc.getByText('Words 2')).toBeVisible();
  expect(doc.getByText('Present 2')).toBeVisible();
  expect(doc.queryByText('Present 1')).toBeNull();
  await userEvent.click(doc.getByRole('button', { name: 'Save slide' }));
  expect(await doc.findByRole('button', { name: 'Remove saved slide' })).toHaveAttribute('aria-pressed', 'true');
});

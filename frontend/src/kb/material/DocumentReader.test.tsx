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

it('[feature:reader.ocr] reads image-only pages on request and replaces the gap with selectable text', async () => {
  const world = docWorld();
  const m = world.materials.find((item) => item.id === 'm-tb')!;
  m.origin = { type: 'file', file_name: 'book.pdf', url: null, display_format: 'document' };
  m.kind = 'pdf';
  m.fragments.forEach((f) => { f.page = 3; });
  world.displays = { [m.id]: { format: 'document', page_count: 3, content: '<section data-page="1"><figure data-asset="scan"></figure></section>' } };
  world.paperPages = { [m.id]: [1, 2].map((page) => ({ page, image: 'data:image/webp;base64,UklGRg==', width: 600, height: 840 })) };
  world.textRegions = { [m.id]: { engine: 'tesseract', regions: [1, 2].map((page) => ({
    page, text: 'Remember history ' + page, confidence: 0.96, rect: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 },
  })) } };
  const { services, fake } = renderKb({ world });
  const reads = () => fake.calls.filter((req) => req.path.endsWith('/recognition-check'));
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => services.ui.getState().openDocument({ type: 'material', id: m.id }));
  const doc = within(await screen.findByRole('complementary', { name: 'Document' }));
  const button = await doc.findByRole('button', { name: 'Read the text on these pages' });
  expect(doc.getByText('Pages 1–2 are pictures of pages')).toBeVisible();
  expect(reads()).toHaveLength(0);
  await userEvent.click(button);
  expect(await doc.findByText('Remember history 1')).toBeVisible();
  expect(reads()).toHaveLength(1);
  expect(doc.queryByLabelText('Pages without text')).toBeNull();
  await userEvent.click(doc.getByRole('button', { name: 'Next page' }));
  expect(await doc.findByText('Remember history 2')).toBeVisible();
});

it('[feature:media.slides] opens the full deck on the cited slide and highlights the source words', async () => {
  const world = docWorld();
  const m = world.materials.find((item) => item.id === 'm-tb')!;
  m.origin = { type: 'file', file_name: 'slides.key', url: null, display_format: 'document' };
  m.fragments.forEach((f) => { f.page = f.seg === 1 ? 1 : 2; });
  world.presentations = { [m.id]: { source: 'key', slides: [1, 2].map((n) => ({
    n, title: 'Topic ' + n, image: 'data:image/webp;base64,UklGRg==', notes: 'Present ' + n,
    text: m.fragments.filter((f) => f.page === n).map((f) => f.text).join('\n'),
  })) } };
  const { services } = renderKb({ world });
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => services.ui.getState().openDocument({ type: 'material', id: m.id, seg: 2, quote: 'average uncertainty' }));
  const doc = within(await screen.findByRole('complementary', { name: 'Document' }));
  await userEvent.click(await doc.findByRole('button', { name: 'Open full material' }));
  expect(await doc.findByRole('button', { name: 'Slide 2' })).toHaveAttribute('aria-current', 'true');
  const quote = doc.getByText('average uncertainty', { selector: 'mark' });
  expect(quote.closest('[data-target-key]')).toHaveAttribute('data-target-key', 'seg-2');
  await userEvent.click(doc.getByRole('button', { name: 'Previous slide' }));
  expect(doc.getByText('Present 1')).toBeVisible();
  act(() => {
    services.ui.getState().openDocument({ type: 'material', id: m.id, seg: 3 });
    services.ui.getState().openFullMaterial();
  });
  expect(doc.getByRole('button', { name: 'Slide 2' })).toHaveAttribute('aria-current', 'true');
  expect(doc.getByText('Present 2')).toBeVisible();
});

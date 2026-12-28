import { expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { docWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

it('opts in only for new image files, explains an empty result, and resets on next import', async () => {
  const user = userEvent.setup();
  const importSelection = vi.fn(async () => ({
    ok: true as const, status: 201,
    data: { material: { id: 'chart', title: 'Chart', status: 'ready', fragment_count: 0 } },
  }));
  renderKb({
    world: docWorld(), prefs: { section: 'materials' },
    bridge: { nativeIntake: {
      chooseMaterialFiles: async () => ({ rejected: [], accepted: [{
        selectionId: 'chart-file', path: '/fixture/chart.png', name: 'chart.png', size: 40, ext: 'png',
        category: 'image', route: 'image', formatId: 'png', mimeType: 'image/png',
        source: 'picker', nativePreviewable: true,
      }] }),
      droppedMaterialFiles: vi.fn(), validateClipboardImage: vi.fn(), imagePreview: vi.fn(), importSelection,
    } },
  });
  const open = async () => {
    await user.click(screen.getByTestId('add-material'));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add material' }));
    await user.click(dialog.getByRole('button', { name: 'choose on the computer' }));
    const ocr = await dialog.findByRole('switch', { name: 'Recognize image text for search' });
    expect(ocr).not.toBeChecked();
    expect(dialog.queryByRole('switch', { name: 'Add to wiki after processing' })).toBeNull();
    return { dialog, ocr };
  };
  await waitFor(() => expect(screen.getByTestId('add-material')).not.toHaveAttribute('aria-disabled'));
  const { dialog, ocr } = await open();
  await user.click(ocr);
  await user.click(dialog.getByRole('button', { name: 'Add' }));
  expect(importSelection).toHaveBeenCalledWith(expect.objectContaining({ imageOcr: true, toWiki: false }));
  expect(await dialog.findByText(/Image saved. No searchable text/)).toBeInTheDocument();
  await user.click(dialog.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add material' })).toBeNull());
  const next = await open();
  await user.click(next.dialog.getByRole('button', { name: 'Add' }));
  expect(importSelection).toHaveBeenLastCalledWith(expect.not.objectContaining({ imageOcr: true }));
});

import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { baseWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

const FRAME = 'frm-4120-aa1122bb';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n08AAAAASUVORK5CYII=';

it('shows saved pin metadata on the full linked material and reads its exact image when asked', async () => {
  const world = baseWorld();
  const material = world.materials.find((item) => item.kind === 'recording');
  if (!material) { throw new Error('Expected a material fixture'); }
  material.kind = 'video_link';
  world.savedFrames = { [material.id]: [{
    meta: { frame_id: FRAME, timestamp_ms: 4120, pinned: true },
    image: { frame_id: FRAME, media_type: 'image/png', data: PNG, size: atob(PNG).length },
  }] };
  const create = vi.fn(() => 'blob:material-pin');
  const revoke = vi.fn();
  const Url = class extends URL {
    static override createObjectURL = create;
    static override revokeObjectURL = revoke;
  };
  vi.stubGlobal('URL', Url);
  const { fake, services, unmount } = renderKb({ world });
  try {
    const user = userEvent.setup();
    act(() => services.ui.getState().openDocument({ type: 'material', id: material.id, seg: 1, quote: 'First paragraph' }));
    const doc = within(await screen.findByRole('complementary', { name: 'Document' }));
    const full = await doc.findByRole('button', { name: 'Open full material' });
    const list = `/kb/materials/${material.id}/saved-frames`;
    const image = `${list}/${FRAME}`;
    expect(fake.calls.some(({ path }) => path === list)).toBe(false);
    await user.click(full);
    const frames = within(await doc.findByRole('region', { name: 'Saved video frames' }));
    expect(frames.getByText('Pinned frame · 00:04.120')).toBeVisible();
    expect(fake.calls.filter(({ path, method }) => method === 'GET' && path === list)).toHaveLength(1);
    expect(fake.calls.some(({ path }) => path === image)).toBe(false);
    await user.click(frames.getByRole('button', { name: 'Show saved frame at 00:04.120' }));
    expect(await frames.findByRole('img', { name: `${material.title} at 00:04.120` })).toHaveAttribute('src', 'blob:material-pin');
    expect(fake.calls.filter(({ path, method }) => method === 'GET' && path === image)).toHaveLength(1);
  } finally {
    unmount();
    vi.unstubAllGlobals();
  }
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:material-pin');
});

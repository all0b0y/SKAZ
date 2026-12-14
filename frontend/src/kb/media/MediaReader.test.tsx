import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { KbPlayback } from '../../api/kb/types.gen';
import { baseWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

const playback: KbPlayback = {
  kind: 'file', url: 'skaz-media://library/m1', path: '/Movies/entropy.mp4', file_state: 'found',
  duration_ms: 502_000, stills: 'not_allowed', chapters: [{ start_ms: 400_000, title: 'Entropy' }],
};

async function open(source: KbPlayback) {
  const world = baseWorld();
  const material = world.materials[0]!;
  material.kind = source.kind === 'embed' ? 'video_link' : 'video';
  world.playback = { [material.id]: source };
  const chooseMovedFile = vi.fn(async () => '/Desktop/new.mp4');
  const showMaterialFile = vi.fn(async () => true);
  const { services, fake } = renderKb({ world, bridge: { chooseMovedFile, showMaterialFile } });
  act(() => services.ui.getState().openDocument({ type: 'material', id: material.id }));
  const player = await screen.findByRole('region', { name: 'Media player' });
  return { fake, chooseMovedFile, showMaterialFile, player, view: within(player), user: userEvent.setup() };
}

afterEach(() => vi.restoreAllMocks());

it('[feature:media.video] seeks to a line and chapter, shows captions and controls actual playback', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const { view, user, player } = await open(playback);
  const video = player.querySelector('video')!;
  expect(video.src).toBe(playback.url);
  await user.click(view.getByRole('button', { name: '08:12' }));
  expect(video.currentTime).toBe(492);
  expect(play).toHaveBeenCalledOnce();
  fireEvent.play(video);
  expect(view.getByRole('button', { name: 'Pause' })).toBeVisible();
  expect(view.getAllByText('First paragraph of the source.')).toHaveLength(2);
  await user.click(view.getByRole('button', { name: 'Captions' }));
  expect(view.getAllByText('First paragraph of the source.')).toHaveLength(1);
  await user.selectOptions(view.getByLabelText('Speed'), '1.5');
  expect(video.playbackRate).toBe(1.5);
  await user.click(view.getByRole('radio', { name: 'Chapters' }));
  await user.click(view.getByRole('button', { name: /Entropy/ }));
  expect(video.currentTime).toBe(400);
  await user.click(view.getByRole('button', { name: 'Fill the window' }));
  expect(player).toHaveAttribute('data-fill', 'true');
  fireEvent.keyDown(player, { key: 'Escape' });
  expect(player).toHaveAttribute('data-fill', 'false');
});

it('[feature:media.file] keeps the transcript while missing, locates the chosen file, and reveals it by ID', async () => {
  const { fake, player, user, view, chooseMovedFile, showMaterialFile } = await open({ ...playback, url: null, file_state: 'moved' });
  expect(player.querySelector('video')).toBeNull();
  expect(view.getByText('First paragraph of the source.')).toBeVisible();
  await user.click(view.getByRole('button', { name: 'Find the file…' }));
  expect(chooseMovedFile).toHaveBeenCalledWith('m1');
  expect(fake.calls).toContainEqual(expect.objectContaining({
    path: '/kb/materials/m1/file', method: 'PUT', body: { path: '/Desktop/new.mp4' },
  }));
  await user.click(await screen.findByRole('button', { name: 'Show in folder' }));
  expect(showMaterialFile).toHaveBeenCalledWith('m1');
  expect(screen.getByRole('region', { name: 'Media player' }).querySelector('video')).toHaveAttribute('src', playback.url);
});

it('[feature:media.video] follows only the selected source player and seeks without exposing local data', async () => {
  const origin = 'https://player.vimeo.com';
  const url = origin + '/video/154048';
  const { view, player, user } = await open({ ...playback, kind: 'embed', file_state: null, path: null, url });
  expect(player.querySelector('video')).toBeNull();
  const frame = player.querySelector('iframe')!;
  expect(frame.src).toBe(url);
  const send = vi.spyOn(frame.contentWindow!, 'postMessage');
  const tick = (from: string) => window.dispatchEvent(new MessageEvent('message', {
    source: frame.contentWindow, origin: from, data: { event: 'timeupdate', data: { seconds: 493 } },
  }));
  act(() => { tick('https://example.com'); });
  expect(view.getByRole('slider')).toHaveValue('0');
  act(() => { tick(origin); });
  await waitFor(() => expect(view.getByRole('slider')).toHaveValue('493'));
  await user.click(view.getByRole('button', { name: '08:12' }));
  expect(send).toHaveBeenCalledWith(JSON.stringify({ method: 'setCurrentTime', value: 492 }), origin);
});

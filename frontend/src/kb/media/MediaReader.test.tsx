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
it.each(['allowed', 'not_allowed'] as const)('[feature:media.moments] respects linked still permissions in the player and editor (%s)', async (stills) => {
  const { view, user, player } = await open({
    ...playback, kind: 'embed', file_state: null, path: null, url: 'https://player.vimeo.com/video/154048', stills,
  });
  const allowed = stills === 'allowed';
  expect(player).toHaveTextContent(allowed ? 'SKAZ keeps the transcript, saved stills and your moments.'
    : 'SKAZ keeps only the transcript and your moments.');
  await user.click(view.getByRole('button', { name: 'Save a moment' }));
  const editor = within(await screen.findByRole('dialog', { name: 'Save a moment' }));
  const retain = editor.getByRole('checkbox');
  if (allowed) {
    expect(retain).toBeEnabled();
    expect(retain).toBeChecked();
  } else {
    expect(retain).toBeDisabled();
    expect(retain).not.toBeChecked();
  }
});

it('[feature:media.moments] saves a span, edits its title and note, replays to its end, then removes it', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const { player, view, user, fake } = await open(playback);
  const video = player.querySelector('video')!;
  video.currentTime = 493;
  fireEvent.timeUpdate(video);
  fireEvent.keyDown(player, { key: 'm' });
  const form = within(await screen.findByRole('dialog', { name: 'Save a moment' }));
  expect(form.getByRole('checkbox')).toBeDisabled();
  await user.click(form.getByRole('button', { name: 'Start 5 s later' }));
  await user.clear(form.getByLabelText('Title'));
  await user.type(form.getByLabelText('Title'), 'Review');
  await user.type(form.getByLabelText('Note'), 'Check the source.');
  await user.click(form.getByRole('button', { name: 'Save moment' }));
  expect(await view.findByText('Check the source.')).toBeVisible();
  expect(fake.world.clips?.m1?.[0]).toMatchObject({
    title: 'Review', note: 'Check the source.', target: { kind: 'moment', start_ms: 493_000, end_ms: 502_000 },
  });
  await user.click(view.getByRole('button', { name: 'Edit Review' }));
  const edit = within(await screen.findByRole('dialog', { name: 'Edit moment' }));
  await user.type(edit.getByLabelText('Title'), ' again');
  await user.clear(edit.getByLabelText('Note'));
  await user.click(edit.getByRole('button', { name: 'Save moment' }));
  expect(await view.findByText('Review again')).toBeVisible();
  expect(fake.world.clips?.m1?.[0]?.note).toBeNull();
  await user.click(view.getByRole('button', { name: 'Replay moments' }));
  expect(video.currentTime).toBe(493);
  expect(play).toHaveBeenCalled();
  video.currentTime = 502;
  fireEvent.timeUpdate(video);
  await waitFor(() => expect(pause).toHaveBeenCalled());
  await user.click(view.getByRole('button', { name: 'Delete Review again' }));
  await waitFor(() => expect(view.getByRole('button', { name: 'Replay moments' })).toBeDisabled());
  await user.click(await screen.findByRole('button', { name: 'Undo' }));
  expect(await view.findByText('Review again')).toBeVisible();
});

it('[feature:media.moments] advances automatically between chronologically sorted spans', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const { player, view, user } = await open(playback);
  const video = player.querySelector('video')!;
  for (const t of [100, 10]) {
    video.currentTime = t;
    fireEvent.timeUpdate(video);
    await user.click(view.getByRole('button', { name: 'Save a moment' }));
    const form = within(await screen.findByRole('dialog', { name: 'Save a moment' }));
    await user.click(form.getByRole('button', { name: 'Save moment' }));
    await view.findByRole('radio', { name: t === 100 ? 'Moments 1' : 'Moments 2' });
  }
  await user.click(view.getByRole('button', { name: 'Replay moments' }));
  expect(video.currentTime).toBe(5);
  video.currentTime = 35;
  fireEvent.timeUpdate(video);
  await waitFor(() => expect(video.currentTime).toBe(95));
  await user.click(view.getByRole('button', { name: 'Stop' }));
  expect(view.queryByRole('button', { name: 'Stop' })).toBeNull();
});

it.each(['video', 'audio'] as const)('[feature:media.file] reconnects a failed local %s import before a separate retry', async (kind) => {
  const world = baseWorld();
  const item = world.materials[0]!;
  const name = kind === 'audio' ? 'lecture.mp3' : 'lecture.mp4';
  Object.assign(item, { kind, status: 'failed', can_retry: true, failure_reason: 'The import was interrupted.' });
  world.playback = { [item.id]: { ...playback, path: '/Downloads/' + name, file_state: 'moved', url: null } };
  const chooseMovedFile = vi.fn(async (): Promise<string | null> => '/Desktop/' + name).mockResolvedValueOnce(null);
  const { services, fake } = renderKb({ world, bridge: { chooseMovedFile } });
  act(() => services.ui.getState().openDocument({ type: 'material', id: item.id }));
  const failed = within(await screen.findByRole('note', { name: 'Recognition failed' }));
  const locate = await failed.findByRole('button', { name: 'Find the file…' });
  const retry = failed.getByRole('button', { name: 'Retry' });
  const writes = () => fake.calls.filter((req) => req.path.endsWith('/retry') || req.path.endsWith('/file'));
  expect(retry).toBeDisabled();
  await userEvent.click(locate);
  expect(chooseMovedFile).toHaveBeenCalledWith(item.id);
  expect(writes()).toHaveLength(0);
  await userEvent.click(locate);
  expect(await failed.findByRole('status')).toHaveTextContent('File found');
  expect(writes()).toEqual([expect.objectContaining({
    method: 'PUT', path: '/kb/materials/' + item.id + '/file', body: { path: '/Desktop/' + name },
  })]);
  expect(retry).toBeEnabled();
  await userEvent.click(retry);
  await waitFor(() => expect(writes()[1]).toMatchObject({ method: 'POST', path: '/kb/imports/' + item.id + '/retry' }));
});

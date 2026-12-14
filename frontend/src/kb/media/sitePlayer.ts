/** Narrow message vocabulary between the embedded player and the local transcript clock. */
const YOUTUBE = 'https://www.youtube-nocookie.com';
const VIMEO = 'https://player.vimeo.com';
const RUTUBE = 'https://rutube.ru';
const VK = 'https://vk.com';

export type PlayerAction = 'init' | 'play' | 'pause' | 'seek' | 'rate';

export function canSetRate(origin: string) {
  return !origin || origin === YOUTUBE || origin === VIMEO;
}

export function siteCommand(frame: HTMLIFrameElement, action: PlayerAction, value?: number) {
  const player = frame.contentWindow;
  const origin = new URL(frame.src).origin;
  if (!player) { return; }
  const send = (message: object) => player.postMessage(JSON.stringify(message), origin);
  if (origin === YOUTUBE) {
    if (action === 'init') {
      send({ event: 'listening', id: frame.id });
      send({ event: 'command', func: 'addEventListener', args: ['onStateChange'] });
    } else {
      const func = { play: 'playVideo', pause: 'pauseVideo', seek: 'seekTo', rate: 'setPlaybackRate' }[action];
      send({ event: 'command', func, args: action === 'seek' ? [value, true] : value === undefined ? [] : [value] });
    }
  } else if (origin === VIMEO) {
    if (action === 'init') {
      for (const name of ['timeupdate', 'play', 'pause', 'ended', 'error']) {
        send({ method: 'addEventListener', value: name });
      }
    } else {
      send({ method: action === 'seek' ? 'setCurrentTime' : action === 'rate' ? 'setPlaybackRate' : action, value });
    }
  } else if (origin === RUTUBE && action !== 'init' && action !== 'rate') {
    send({ type: 'player:' + (action === 'seek' ? 'setCurrentTime' : action), data: { time: value } });
  } else if (origin === VK && action !== 'rate') {
    const message = action === 'seek' ? { method: action, time: value } : { method: action };
    // The public VK embed can redirect from vk.com to vkvideo.ru.
    player.postMessage(message, VK);
    player.postMessage(message, 'https://vkvideo.ru');
  }
}

function fields(data: unknown): Record<string, unknown> {
  if (data && typeof data === 'object' && !Array.isArray(data)) { return data as Record<string, unknown>; }
  return {};
}

export function siteEvent(frame: HTMLIFrameElement, event: MessageEvent<unknown>) {
  const origin = new URL(frame.src).origin;
  if (event.source !== frame.contentWindow
      || (event.origin !== origin && !(origin === VK && event.origin === 'https://vkvideo.ru'))) { return null; }
  let raw = event.data;
  if (typeof raw === 'string') {
    if (raw.length > 100_000) { return null; }
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  const message = fields(raw);
  const info = fields(message.info);
  const data = fields(message.data);
  const state = origin === YOUTUBE
    ? message.event === 'onStateChange' ? message.info : info.playerState
    : message.state ?? data.state ?? message.event;
  const time = info.currentTime ?? data.seconds ?? data.time ?? message.time;
  const duration = info.duration ?? data.duration ?? message.duration;
  const playing = [1, 'play', 'playing', 'started', 'resumed'].includes(state as string | number) ? true
    : [0, 2, 'pause', 'paused', 'ended', 'stopped'].includes(state as string | number) ? false : null;
  return {
    playing,
    error: message.event === 'error' || message.event === 'onError' || message.type === 'player:error',
    time: typeof time === 'number' && Number.isFinite(time) && time >= 0 ? time : null,
    duration: typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : null,
  };
}

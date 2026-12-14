/** Narrow message vocabulary between the embedded player and the local transcript clock. */
const YOUTUBE = 'https://www.youtube-nocookie.com';
const VIMEO = 'https://player.vimeo.com';
const RUTUBE = 'https://rutube.ru';
const VK = 'https://vk.com';

export type PlayerAction = 'init' | 'play' | 'pause' | 'seek' | 'rate';

export function canSetRate(origin: string) {
  return !origin || origin === YOUTUBE || origin === VIMEO;
}

type PlayerCommand =
  | { event: 'listening'; id: string }
  | { event: 'command'; func: string; args: Array<number | boolean | string | undefined> }
  | { method: string; value?: number | string }
  | { type: string; data: { time?: number } };

export function siteCommand(frame: HTMLIFrameElement, action: PlayerAction, value?: number) {
  const player = frame.contentWindow;
  const origin = new URL(frame.src).origin;
  if (!player) { return; }
  const send = (message: PlayerCommand) => player.postMessage(JSON.stringify(message), origin);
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

export function siteEvent(frame: HTMLIFrameElement, event: MessageEvent<unknown>) {
  const origin = new URL(frame.src).origin;
  if (event.source !== frame.contentWindow
      || (event.origin !== origin && !(origin === VK && event.origin === 'https://vkvideo.ru'))) { return null; }
  let raw = event.data;
  if (typeof raw === 'string') {
    if (raw.length > 100_000) { return null; }
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return null; }
  const message = {
    event: 'event' in raw ? raw.event : undefined,
    type: 'type' in raw ? raw.type : undefined,
    state: 'state' in raw ? raw.state : undefined,
    info: 'info' in raw ? raw.info : undefined,
    time: 'time' in raw ? raw.time : undefined,
    duration: 'duration' in raw ? raw.duration : undefined,
  };
  const detail = 'data' in raw ? raw.data : undefined;
  const info = message.info && typeof message.info === 'object' && !Array.isArray(message.info) ? message.info : {};
  const data = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {};
  const state = origin === YOUTUBE
    ? message.event === 'onStateChange' ? message.info : 'playerState' in info ? info.playerState : undefined
    : message.state ?? ('state' in data ? data.state : undefined) ?? message.event;
  const time = ('currentTime' in info ? info.currentTime : undefined) ?? ('seconds' in data ? data.seconds : undefined)
    ?? ('time' in data ? data.time : undefined) ?? message.time;
  const duration = ('duration' in info ? info.duration : undefined) ?? ('duration' in data ? data.duration : undefined) ?? message.duration;
  const playing = typeof state !== 'string' && typeof state !== 'number' ? null
    : [1, 'play', 'playing', 'started', 'resumed'].includes(state) ? true
      : [0, 2, 'pause', 'paused', 'ended', 'stopped'].includes(state) ? false : null;
  return {
    playing,
    error: message.event === 'error' || message.event === 'onError' || message.type === 'player:error',
    time: typeof time === 'number' && Number.isFinite(time) && time >= 0 ? time : null,
    duration: typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : null,
  };
}

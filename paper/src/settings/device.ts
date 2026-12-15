import { get, invalidate, send } from '../core';

type Devices = { mic: string; systemAudio: boolean };
interface RecordingSettings { input_device_id: string|null; capture_system_audio: boolean }

function devices(settings: RecordingSettings): Devices {
  return { mic: settings.input_device_id || '', systemAudio: settings.capture_system_audio };
}

export async function getDevices(): Promise<Devices> {
  return devices(await get<RecordingSettings>('/settings'));
}

export async function setDevices(change: Partial<Devices>): Promise<Devices> {
  const saved = devices(await send<RecordingSettings>('PUT', '/settings', {
    input_device_id: change.mic, capture_system_audio: change.systemAudio,
  }));
  invalidate('settings:devices');
  window.dispatchEvent(new CustomEvent('paper:devices', { detail: saved }));
  return saved;
}

// Share the active recording analyser. Opening Settings must not start microphone capture.
const meters = new Set<(level:number) => void>();
export function recordingLevel(bins?:Float32Array) {
  if (!meters.size) {return;}
  const level = bins ? Math.round(10 * Math.max(...bins)) : 0;
  meters.forEach(draw => draw(level));
}

export function observeMeter(element:HTMLElement) {
  const dots = [...element.querySelectorAll('i')];
  let last = 0;
  function draw(count:number) {
    if (count === last) {return;}
    dots.forEach((dot,i) => dot.classList.toggle('on',i<count));
    last = count;
  }
  meters.add(draw);
  return () => { meters.delete(draw); };
}

// The supplied Sounds control has Off and Subtle. Web Audio is local and
// independent of the OS alert volume. No output device stays open between cues.
let blocked = false;
let current: AudioContext | undefined;
let last = -Infinity;
export async function silence() {
  const audio = current;
  current = undefined;
  if (audio && audio.state !== 'closed') {await audio.close().catch(() => undefined);}
}
export async function muteForCapture(mute: boolean) {
  blocked = mute;
  if (mute) {await silence();}
}

export function chime(error: boolean) {
  const now = performance.now();
  if (blocked || current || now - last < 650 || !navigator.userActivation.hasBeenActive) {return;}
  last = now;
  try {
    const audio = new AudioContext();
    current = audio;
    const oscillator = audio.createOscillator();
    const envelope = audio.createGain();
    const at = audio.currentTime;
    oscillator.frequency.value = error ? 392 : 784;
    envelope.gain.setValueAtTime(0, at);
    envelope.gain.linearRampToValueAtTime(0.025, at + 0.008);
    envelope.gain.exponentialRampToValueAtTime(0.0001, at + 0.16);
    oscillator.connect(envelope).connect(audio.destination);
    const finish = () => { if (current === audio) {void silence();} };
    const cleanup = window.setTimeout(finish, 1000);
    oscillator.onended = () => {clearTimeout(cleanup); finish();};
    oscillator.start(at);
    oscillator.stop(at + 0.17);
  } catch {void silence();}
}

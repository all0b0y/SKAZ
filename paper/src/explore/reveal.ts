import { isPageHidden } from '../shared/visibility';

const CELL = 14;
const LASTS = 640;
/** The topics the agent has just led to. Going there oneself is an ordinary page. */
const led = new Set<string>();
export const lead = (topicId: string) => { led.add(topicId); };
export const wasLed = (topicId: string) => led.delete(topicId);

const noise = (n: number) => { const v = Math.sin(n) * 43_758.5453; return v - Math.floor(v); };
/** The page opens from cells, as the agent itself does, beginning at the place where it sits. Returns a way to stop. */
export function reveal(host: HTMLElement, colour: string) {
  const canvas = document.createElement('canvas');
  const paint = canvas.getContext('2d');
  if (!paint || isPageHidden()) {return () => {};}
  const width = Math.ceil(host.clientWidth / CELL);
  const height = Math.ceil(host.clientHeight / CELL);
  Object.assign(canvas, { width, height, className: 'x-cells' });
  canvas.setAttribute('aria-hidden', 'true');
  const opens = Array.from({ length: width * height }, (_, i) =>
    Math.hypot(i % width - width * 0.22, Math.floor(i / width) - height * 0.86) / Math.hypot(width, height) * 0.74 + noise(i * 7 + 3) * 0.2);
  host.append(canvas);
  // The canvas takes a finished colour, not a rule for one.
  const page = getComputedStyle(canvas).color;
  const start = performance.now();
  let frame = 0;
  const draw = (now: number) => {
    const gone = (now - start) / LASTS;
    if (gone >= 1) {canvas.remove(); return;}
    paint.clearRect(0, 0, width, height);
    opens.forEach((at, i) => {
      if (gone >= at) {return;}
      paint.fillStyle = at - gone < 0.035 ? colour : page;
      paint.fillRect(i % width, Math.floor(i / width), 1, 1);
    });
    frame = requestAnimationFrame(draw);
  };
  draw(start);
  return () => { cancelAnimationFrame(frame); canvas.remove(); };
}

/* r057 · the pond on the home sheet: water, reeds, lily pads and, at night, a moon with its track. Everything is laid on the
   same grid as the animals. The caller owns the canvas and decides when to draw; the picture depends on its arguments only. */

/** The same number for the same cell every time, so that nothing flickers from frame to frame. */
const noise = (i, j) => { const v = Math.sin(i * 127.1 + j * 311.7) * 43_758.5453; return v - Math.floor(v); };

function sky({ cell, cols, top, t, size, veil }, moon) {
  for (let k = 0; k < 26; k += 1) {
    const i = Math.floor(noise(k, 1) * cols), j = Math.floor(noise(k, 2) * (top - 8));
    const twinkle = Math.abs(Math.sin(t * (0.3 + noise(k, 3) * 0.5) + k));
    cell(i, j, (0.12 + 0.3 * twinkle) * veil(i * size, j * size, 0));
  }
  for (let j = -4; j <= 4; j += 1) {for (let i = -4; i <= 4; i += 1) {
    if (Math.hypot(i, j) < 4.1 && Math.hypot(i + 2.2, j + 1.1) > 3.7) {cell(moon + i, 7 + j, 0.5 + noise(i + 9, j + 9) * 0.25);}
  }}
}

function surface({ cell, cols, rows, top, t }) {
  for (let j = 0; j < rows; j += 1) {
    const deep = j / rows;
    for (let i = 0; i < cols; i += 1) {
      const n = noise(i, j);
      let a = 0.09 + 0.1 * deep;
      if (j === 0) {a = Math.sin(i * 0.24 + t * 0.9) + Math.sin(i * 0.09 - t * 0.5) > -0.35 ? 0.4 : 0.14;}
      else if (n > 0.28 && Math.sin(j * 1.2 - t * 0.75 + Math.sin(i * 0.12 + t * 0.25) * 1.7 + i * 0.045) > 0.74) {a += 0.17 * (1 - deep * 0.7);}
      cell(i, top + j, a * (0.82 + n * 0.36));
    }
  }
}

function moonTrack({ cell, rows, top, t }, moon) {
  for (let j = 1; j < rows; j += 1) {for (let i = -3; i <= 3; i += 1) {
    if (noise(i + 40, j + Math.floor(t * 1.4)) > 0.52 + Math.abs(i) * 0.12) {cell(moon + i, top + j, 0.26 * (1 - j / rows));}
  }}
}

/** Lily pads drift a cell to either side. */
function lilies({ cell, cols, top, t }) {
  for (const [x, length] of [[0.27, 6], [0.71, 7], [0.78, 4]]) {
    const from = Math.round(cols * x + Math.sin(t * 0.18 + x * 20) * 1.4);
    for (let i = 0; i < length; i += 1) {
      cell(from + i, top + 1, 0.55 + noise(i, 7) * 0.2);
      if (i > 0 && i < length - 1) {cell(from + i, top + 2, 0.38);}
    }
  }
}

function reeds(ctx, { cell, cols, top, t, size }) {
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = `600 ${size + 1}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
  const stem = (x, height, k) => {
    const lean = (noise(k, 11) - 0.5) * 5 + Math.sin(t * 0.55 + k) * 0.9, tall = Math.round(height);
    let last = Math.round(x);
    for (let n = 0; n <= tall; n += 1) {
      const i = Math.round(x + lean * (n / tall) ** 2), j = top - n;
      if (n > tall - 3 && k % 3 === 0) {cell(i, j, 0.72);}
      else { ctx.globalAlpha = 0.62; ctx.fillText(i > last ? '/' : i < last ? '\\' : '|', i * size + size / 2, j * size + size / 2); }
      last = i;
    }
  };
  for (let k = 0; k < 7; k += 1) {
    stem(1.5 + k * 1.9 + noise(k, 5), 7 + noise(k, 6) * 10, k);
    stem(cols - 2.5 - k * 1.7 - noise(k, 8), 6 + noise(k, 9) * 9, k + 20);
  }
}

/** Where the water begins. The home sheet and the startup screen share it, so that one can turn into the other. */
export const shoreOf = (h, clear, cell) => Math.round(Math.max(h * 0.73, clear) / cell) * cell;

export function drawPond(ctx, { w, h, shore, cell: size, t, night, tint, veil }) {
  const cell = (i, j, alpha) => { ctx.globalAlpha = alpha; ctx.fillRect(i * size + 1, j * size + 1, size - 2, size - 2); };
  const view = { cell, size, t, veil, cols: Math.ceil(w / size), rows: Math.ceil((h - shore) / size), top: shore / size };
  const moon = Math.round(view.cols * 0.86);
  ctx.globalAlpha = 1; ctx.clearRect(0, 0, w, h);
  if (night) { ctx.fillStyle = tint.moon; sky(view, moon); }
  ctx.fillStyle = tint.water; surface(view);
  if (night) { ctx.fillStyle = tint.moon; moonTrack(view, moon); }
  ctx.fillStyle = tint.reed; lilies(view); reeds(ctx, view);
}

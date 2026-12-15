// R053 js/fx.js. Paint the supplied halftone once at its final frame.
import { clamp as cl } from '../reference/core';
const FX = {};
  const probe = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  function rgbOf(host, value) {
    const i = document.createElement('i');
    i.style.cssText = `display:none;color:${value}`;
    host.append(i);
    const c = getComputedStyle(i).color;
    i.remove();
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = '#000';
    probe.fillStyle = c;
    probe.fillRect(0, 0, 1, 1);
    const d = probe.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]];
  }
  FX.colors = (host) => ({ ink: rgbOf(host, 'var(--kb-text)'), accent: rgbOf(host, 'var(--kb-fx-accent)'), pane: rgbOf(host, 'var(--kb-bg)') });
  const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${cl(a, 0, 1).toFixed(3)})`;
  function canvasIn(host, cls = '') {
    const cv = document.createElement('canvas');
    if (cls) {cv.className = cls;}
    cv.setAttribute('aria-hidden', 'true');
    cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none';
    host.append(cv);
    host.classList.add('has-canvas');
    const ctx = cv.getContext('2d');
    const size = { w: 0, h: 0, dpr: 1 };
    const fit = () => {
      const r = {width:host.offsetWidth, height:host.offsetHeight};
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height));
      if (w === size.w && h === size.h && dpr === size.dpr) {return false;}
      Object.assign(size, { w, h, dpr });
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return true;
    };
    fit();
    return { cv, ctx, size, fit };
  }
  const STRIPES = [[16, 30, true], [30, 14, false], [40, 22, false], [50, 12, false], [60, 26, false], [70, 18, false]];
  function halftoneDots(w, h, s) {
    const sp = 4 * s;
    const sheets = [
      { cx: w / 2 - 26 * s, cy: h / 2 + 5 * s, w: 64 * s, h: 84 * s, a: -0.16, v: 0.1 },
      { cx: w / 2 + 26 * s, cy: h / 2 + 4 * s, w: 64 * s, h: 84 * s, a: 0.14, v: 0.12 },
      { cx: w / 2, cy: h / 2, w: 70 * s, h: 90 * s, a: 0, v: 0.12, top: true },
    ];
    const out = [], md = Math.hypot(w / 2, h / 2);
    for (let y = sp / 2, row = 0; y < h; y += sp, row++) {
      for (let x = sp / 2 + (row % 2) * (sp / 2); x < w; x += sp) {
        let tone = 0, accent = false;
        for (const sh of sheets) {
          const dx = x - sh.cx, dy = y - sh.cy;
          const u = dx * Math.cos(-sh.a) - dy * Math.sin(-sh.a), v = dx * Math.sin(-sh.a) + dy * Math.cos(-sh.a);
          const ex = sh.w / 2 - Math.abs(u), ey = sh.h / 2 - Math.abs(v);
          if (ex < 0 || ey < 0) {continue;}
          let tt = Math.min(ex, ey) < 3 * s ? 0.85 : sh.v;
          accent = false;
          if (sh.top && tt < 0.5) {
            const fromTop = v + sh.h / 2, fromLeft = u + sh.w / 2;
            for (const [ry, inset, acc] of STRIPES) {
              if (Math.abs(fromTop - ry * s) < 2.2 * s && fromLeft > 9 * s && fromLeft < sh.w - inset * s) { tt = acc ? 0.9 : 0.62; accent = acc; }
            }
          }
          tone = tt;
        }
        if (tone > 0.05) {out.push({ x, y, tone, accent, d: Math.hypot(x - w / 2, y - h / 2) / md });}
      }
    }
    return out;
  }
  FX.halftone = (host) => {
    const cvs = canvasIn(host, 'fx-halftone');
    const colors = FX.colors(host), { w, h } = cvs.size, s = Math.min(w / 200, h / 116);
    const dots = halftoneDots(w, h, s), ctx = cvs.ctx;
    const ink = rgba(colors.ink, 0.72), acc = rgba(colors.accent, 0.9);
    const paint = (t) => {
      ctx.clearRect(0, 0, w, h);
      for (const d of dots) {
        const p = cl((t - d.d * 0.6) / 0.3, 0, 1), g = 1 - (1 - p) ** 3;
        if (g <= 0) {continue;}
        ctx.fillStyle = d.accent ? acc : ink;
        ctx.beginPath();
        ctx.arc(d.x, d.y, Math.max(0.35, 2.1 * d.tone) * s * g, 0, Math.PI * 2);
        ctx.fill();
      }
    };
    paint(1);
    return () => cvs.cv.remove();
  };
export const halftone = FX.halftone;

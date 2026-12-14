import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { $, $$, calm, fit, colours } from '../home/home48.js';

function Target({ kind, rect, title, sub }) {
  return <div className="d9-t" data-t={kind} style={{ left: rect.l, top: rect.t, width: rect.w, height: rect.h }}>
    <svg className="d9-ants" aria-hidden="true"><rect x="1" y="1" rx="18" ry="18" width={rect.w - 2} height={rect.h - 2} /></svg>
    <span className="d9-t__l"><b>{title}</b><small>{sub}</small></span>
  </div>;
}

export function watchFiles(folderName, land) {
  const events = new AbortController();
  const listen = (type, fn) => window.addEventListener(type, fn, { capture: true, signal: events.signal });
  const still = () => calm() || document.hidden;
  const SPRING = 'linear(0, 0.0072, 0.0281, 0.0614, 0.1055 6.4%, 0.2196, 0.3567 13.6%, 0.5081 18.1%, 0.6585 23.2%, 0.7795 28.2%, 0.8762, 0.9476 39%, 0.9977 45%, 1.0279 52%, 1.0384 59%, 1.0326 68%, 1.0106 86%, 1)';
  const GAP = 16;
  let ov = null, st = null;
  const appRect = () => $('.kb-app').getBoundingClientRect();
  const composer = () => { const c = $('.kb-main .cmp'); return c && c.offsetParent ? c : null; };

  function open(count, x, y) {
    if (ov) return;
    const app = $('.kb-app'), a = appRect();
    const cmp = composer();
    ov = document.createElement('div');
    ov.className = 'd9';
    ov.setAttribute('aria-hidden', 'true');
    const main = $('.kb-main').getBoundingClientRect();
    let chat = null, lib;
    if (cmp) {
      const r = cmp.getBoundingClientRect();
      chat = { l: r.left - a.left - 8, t: r.top - a.top - 8, w: r.width + 16, h: r.height + 16 };
      const h = Math.min(220, (r.top - main.top) * 0.42);
      lib = { l: main.left - a.left + main.width / 2 - 210, t: main.top - a.top + (r.top - main.top) * 0.5 - h / 2, w: 420, h };
    } else lib = { l: main.left - a.left + main.width / 2 - 260, t: main.top - a.top + main.height / 2 - 130, w: 520, h: 260 };
    const root = createRoot(ov);
    app.append(ov);
    flushSync(() => root.render(<>
      <canvas className="d9-cv" />
      {chat && <Target kind="chat" rect={chat} title="Attach to this chat"
        sub={`Referenced in your next message, kept in «${folderName()}»`} />}
      <Target kind="lib" rect={lib} title="Add to the library" sub="Choose the folder and what to keep" />
      <div className="d9-g"><i /><i /><i /><span className="d9-g__n">{count}</span></div>
    </>));
    const cv = $('.d9-cv', ov);
    const C = fit(cv);
    const col = colours(ov, { ink: 'var(--kb-text)', accent: 'var(--kb-accent)' });
    st = { root, C, col, x, y, gx: x, gy: y, vx: 0, tilt: 0, born: performance.now(), last: performance.now(), wave: null, target: null, count, a,
      zones: { chat, lib }, raf: 0, closing: false };
    $$('.d9-g i', ov).forEach((c, i) => { c.style.display = i < Math.min(3, count) ? '' : 'none'; });
    if (!still()) {
      ov.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' });
      $$('.d9-t', ov).forEach((t, i) => t.animate([{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'none' }], { duration: 420, delay: 60 + i * 60, easing: SPRING, fill: 'backwards' }));
    }
    tick();
  }
  function over(x, y) {
    if (!st) return;
    st.x = x; st.y = y; st.last = performance.now();
    const { chat } = st.zones;
    const t = chat && x > chat.l - 40 && x < chat.l + chat.w + 40 && y > chat.t - 56 && y < chat.t + chat.h + 40 ? 'chat' : 'lib';
    if (t !== st.target) {
      st.target = t;
      $$('.d9-t', ov).forEach((el) => { el.dataset.on = String(el.dataset.t === t); });
    }
  }
  function close(instant = false) {
    if (!ov) return;
    const el = ov, s = st;
    ov = null; st = null;
    cancelAnimationFrame(s.raf);
    const remove = () => { s.root.unmount(); el.remove(); };
    if (instant || still()) { remove(); return; }
    el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: 'ease-in', fill: 'forwards' }).finished.then(remove, remove);
  }
  /* the dot field, the lens, the ring, the following stack */
  function tick() {
    if (!st) return;
    const s = st, { ctx, w, h } = s.C, now = performance.now();
    if (!s.closing && now - s.last > 400) { close(); return; }
    const k = calm() ? 1 : 0.2;
    const px = s.gx;
    s.gx += (s.x - s.gx) * k; s.gy += (s.y - s.gy) * k;
    s.vx = s.gx - px;
    s.tilt += (Math.max(-14, Math.min(14, s.vx * 1.4)) - s.tilt) * 0.2;
    const g = $('.d9-g', ov);
    if (g && !s.closing) g.style.transform = `translate(${s.gx + 16}px, ${s.gy + 14}px) rotate(${s.tilt.toFixed(2)}deg)`;
    ctx.clearRect(0, 0, w, h);
    const age = (now - s.born) / 1000;
    const R = 160, wave = s.wave ? (now - s.wave.t0) / 1000 : -1;
    const reveal = calm() ? 1e9 : age * 1400;
    for (let y = GAP / 2; y < h; y += GAP) {
      for (let x = GAP / 2; x < w; x += GAP) {
        const dx = x - s.gx, dy = y - s.gy, d = Math.hypot(dx, dy);
        if (d > reveal) continue;
        let r = 0.9, al = 0.16, ox = 0, oy = 0, hot = 0;
        if (d < R) { const f = 1 - d / R; const e = f * f * (3 - 2 * f); r += e * 1.7; al += e * 0.4; hot = e; ox = (dx / (d || 1)) * e * 7; oy = (dy / (d || 1)) * e * 7; }
        if (wave >= 0) {
          const wr = wave * 900, wd = (Math.hypot(x - s.wave.x, y - s.wave.y) - wr) / 46;
          if (wd > -1.8 && wd < 1.8) { const e = Math.exp(-wd * wd * 2) * Math.max(0, 1 - wave / 0.9); r += e * 2; al += e * 0.5; hot = Math.max(hot, e);
            const ux = x - s.wave.x, uy = y - s.wave.y, ud = Math.hypot(ux, uy) || 1; ox += (ux / ud) * e * 9; oy += (uy / ud) * e * 9; }
        }
        ctx.globalAlpha = Math.min(0.75, al);
        ctx.fillStyle = hot > 0.25 ? s.col.accent : s.col.ink;
        ctx.beginPath(); ctx.arc(x + ox, y + oy, r, 0, 6.2832); ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    if (still()) return;   // calm: one still frame, redrawn on dragover
    if (s.wave && wave > 1.1) return;
    s.raf = requestAnimationFrame(tick);
  }
  /* let go: the cards dive into the target, it gulps, a ring runs out */
  function release(files) {
    if (!st) return;
    const s = st;
    s.closing = true;
    const t = s.target || 'lib';
    const zone = s.zones[t];
    const el = $(`.d9-t[data-t=${t}]`, ov), g = $('.d9-g', ov);
    s.wave = { x: s.x, y: s.y, t0: performance.now() };
    if (calm()) tick();
    const cx = zone.l + zone.w / 2, cy = zone.t + zone.h / 2;
    const done = () => {
      const r = el.getBoundingClientRect();
      close();
      land(t, files, { left: r.left, top: r.top, width: r.width, height: r.height });
    };
    if (still()) { setTimeout(done, calm() ? 0 : 500); return; }
    g.animate([{ transform: g.style.transform, opacity: 1 }, { transform: `translate(${cx - 20}px, ${cy - 20}px) rotate(0deg) scale(.4)`, opacity: 0 }],
      { duration: 360, easing: 'cubic-bezier(.5,0,.2,1)', fill: 'forwards' });
    el.animate([{ transform: 'scale(1)' }, { transform: 'scale(.965)', offset: 0.35 }, { transform: 'scale(1.015)', offset: 0.7 }, { transform: 'scale(1)' }], { duration: 520, delay: 260, easing: 'ease-out' });
    setTimeout(done, 720);
  }
  /* ---------------------------------------------------------------- the real thing: files dragged in from the desktop */
  const filesIn = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const busy = () => $('.kb-popover, .kb-modal, .kb-settings') || !$('.kb-main')?.offsetParent;
  listen('dragenter', (e) => {
    if (!filesIn(e) || busy()) return;
    if (e.target.closest?.('.kb-folder')) { close(true); return; }
    e.preventDefault(); e.stopPropagation();
    const a = appRect();
    if (!ov) open(Math.max(1, e.dataTransfer.items?.length || 1), (e.clientX) - a.left, (e.clientY) - a.top);
  });
  listen('dragover', (e) => {
    if (!filesIn(e) || !ov) return;
    if (e.target.closest?.('.kb-folder')) { close(true); return; }
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    const a = appRect();
    over((e.clientX) - a.left, (e.clientY) - a.top);
    if (calm()) tick();
  });
  listen('drop', (e) => {
    if (!ov) return;
    if (e.target.closest?.('.kb-folder')) { close(true); return; }
    e.preventDefault(); e.stopPropagation();
    const files = [...(e.dataTransfer?.files || [])];
    if (st.closing) return;
    if (files.length) release(files); else close();
  });

  listen('dragleave', e => { if (ov && !e.relatedTarget && !st.closing) close(); });
  listen('dragend', () => { if (ov && !st.closing) close(); });
  return () => { events.abort(); close(true); };
}

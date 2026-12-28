import { useEffect, useRef, type FormEventHandler } from 'react';
import { useReducedMotion } from '../ui/motionLevel';
import { PaperIcon } from '../paper/Icon';

// blocks50.js — rotating suggestions and the pixels of the submitted query.
  const PH = ['Find new sources about…', 'sleep and memory consolidation', 'retrieval practice in maths', 'spacing for language vocabulary', 'why cramming feels like it works'];

function vanish(input: HTMLInputElement) {
    const v = input.getBoundingClientRect(), r = v, cs = getComputedStyle(input);
    const dpr = Math.min(2, devicePixelRatio || 1);
    const cv = document.createElement('canvas');
    cv.className = 'v50-cv';
    cv.width = Math.ceil(r.width * dpr); cv.height = Math.ceil(r.height * dpr);
    document.body.append(cv);
    Object.assign(cv.style, { position:'fixed', left:v.left+'px', top:v.top+'px', height:r.height+'px' }); cv.style.width = `${r.width}px`;
    const ctx = cv.getContext('2d'); if (!ctx) { cv.remove(); return; }
    ctx.scale(dpr, dpr);
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    ctx.fillStyle = cs.color;
    ctx.textBaseline = 'middle';
    ctx.fillText(input.value, parseFloat(cs.paddingLeft) || 0, r.height / 2);
    const img = ctx.getImageData(0, 0, cv.width, cv.height).data;
    const pts: Array<{x:number;y:number;vx:number;vy:number;a:number;r:number}> = [];
    for (let y = 0; y < cv.height; y += 2) for (let x = 0; x < cv.width; x += 2) {
      const k = (y * cv.width + x) * 4;
      if ((img[k + 3] ?? 0) > 120) pts.push({ x: x / dpr, y: y / dpr, vx: 0.6 + Math.random() * 1.8, vy: (Math.random() - 0.5) * 1.1, a: 1, r: 0.9 + Math.random() * 0.7 });
    }
    input.classList.add('v50-gone');
    const col = cs.color;
    let t0 = 0;
    const frame = (t: number) => {
      if (document.hidden) { cv.remove(); input.classList.remove("v50-gone"); return; }
      if (!t0) t0 = t;
      const k = (t - t0) / 700;
      ctx.clearRect(0, 0, r.width, r.height);
      ctx.fillStyle = col;
      for (const p of pts) {
        const d = Math.max(0, k - p.x / r.width * 0.5);
        if (d <= 0) { ctx.globalAlpha = 1; ctx.fillRect(p.x, p.y, p.r, p.r); continue; }
        p.x += p.vx * 2.2; p.y += p.vy; p.a = Math.max(0, 1 - d * 1.8);
        ctx.globalAlpha = p.a;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 0.8, 0, Math.PI * 2); ctx.fill();
      }
      if (k < 1.3) requestAnimationFrame(frame);
      else { cv.remove(); input.classList.remove('v50-gone'); }
    };
    requestAnimationFrame(frame);
  }

export function ExploreSearch({query, change, find, busy}: {
  query:string; change:(q:string) => void; find: FormEventHandler<HTMLFormElement>; busy:boolean;
}) {
  const reduced = useReducedMotion();
  const input = useRef<HTMLInputElement>(null);
  const ph = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const node = ph.current;
    if (!node || reduced) { return; }
    let i = 0;
    const timer = window.setInterval(() => {
      if (document.hidden || input.current?.value || !node.animate) { return; }
      i = (i+1) % PH.length;
      node.animate([{ opacity:1, transform:'none' },{ opacity:0, transform:'translateY(-10px)' }], {duration:220, easing:'ease-in', fill:'forwards'}).finished.then(() => {
        node.textContent = i === 0 ? PH[0]! : 'Try: '+PH[i];
        node.animate([{ opacity:0, transform:'translateY(10px)' },{ opacity:1, transform:'none' }], {duration:300,easing:'cubic-bezier(.2,.8,.2,1)',fill:'forwards'});
      }, () => {});
    },3200);
    return () => { clearInterval(timer); node.getAnimations?.().forEach(a => a.cancel()); };
  }, [reduced]);
  return <form className="x-search" data-v50="1" role="search" onSubmit={e => {
    if (!reduced && input.current && query.trim()) { vanish(input.current); }
    find(e);
  }}>
    <span className="x-search__k"><PaperIcon name="search" /></span>
    <input type="search" ref={input} value={query} name="q" maxLength={200} aria-label="Find new sources about" autoComplete="off"
      onChange={e => change(e.currentTarget.value)} onFocus={() => ph.current?.classList.add('is-focus')} onBlur={() => ph.current?.classList.remove('is-focus')} />
    <span ref={ph} className="v50-ph" hidden={!!query} aria-hidden="true">{PH[0]}</span>
    <button className="btn fill" disabled={busy} type="submit">Search</button>
  </form>;
}

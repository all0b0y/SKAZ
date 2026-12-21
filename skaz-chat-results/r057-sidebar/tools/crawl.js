/* Paste into the console of skaz-057-app.html (or run through the browser tools): opens every page and looks for
   script errors, icons without a symbol, leaked undefined/NaN, and content wider than its box. */
(async () => {
  const bad = [], wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const err = (e) => bad.push(`${location.hash}  ERROR ${e.message || e.reason}`);
  addEventListener('error', err); addEventListener('unhandledrejection', err);
  const at = [['chats'], ...CHATS.map((c) => ['chats', { c: c.id }]), ['materials'], ...FOLDERS.map((f) => ['materials', { f: f.id }]), ...MATERIALS.map((m) => ['materials', { m: m.id }]),
    ['wiki'], ['wiki', { k: 'topics' }], ...WIKI.map((p) => ['wiki', { p: p.id }]), ['graph'], ['graph', { n: 'leakage' }], ['explore'], ['explore', { tab: 'map' }], ['explore', { tab: 'how' }],
    ['study'], ...DECKS.map((d) => ['study', { d: d.id }]), ...TESTS.map((t) => ['study', { t: t.id }]), ['study', { tab: 'unclear' }], ['notifications'],
    ...CATALOG.navigation.flatMap((g) => g.items).map(([id]) => ['settings', { tab: id }])];
  const look1 = (name) => {
    for (const u of document.querySelectorAll('.win use, #dialogs use, #pops use, #session use')) { const h = u.getAttribute('href'); if (!h || !document.querySelector(CSS.escape ? '#' + CSS.escape(h.slice(1)) : h)) bad.push(`${name}  no icon ${h}`); }
    const text = document.querySelector('#win').innerText; const m = text.match(/.{0,30}(undefined|NaN|\[object).{0,20}/); if (m) bad.push(`${name}  text «${m[0]}»`);
    for (const el of document.querySelectorAll('#sheet [data-scroll], #mid, #tb, #aside')) if (el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX !== 'visible') bad.push(`${name}  ${el.id || el.className} is ${el.scrollWidth - el.clientWidth}px too wide`);
    if (!document.querySelector('#sheet').innerText.trim()) bad.push(`${name}  empty page`);
  };
  for (const [s, p] of at) { go(s, p || {}); await wait(25); look1(location.hash); }
  removeEventListener('error', err); removeEventListener('unhandledrejection', err);
  return { pages: at.length, bad: [...new Set(bad)] };
})()

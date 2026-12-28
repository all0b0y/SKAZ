// A wiki-like graph: links prefer pages that are already well linked, and pages of the same topic
export function make(count, perNode = 3, seed = 11) {
  let s = seed; const rnd = () => { s = (s * 16_807) % 2_147_483_647; return s / 2_147_483_647; };
  const topics = Math.max(3, Math.round(Math.sqrt(count) / 3)), bag = Array.from({ length: topics }, () => []);
  const W = ['Память', 'Кривая', 'Интервал', 'Проверка', 'Сон', 'Внимание', 'Модель', 'Агент', 'Опыт', 'Метод', 'Оценка', 'Сигнал'];
  const deg = new Array(count).fill(0), seen = new Set(), edges = [];
  const nodes = Array.from({ length: count }, (_, i) => { const t = i % topics; bag[t].push(i); return { id: `${'p'.repeat(1)}_${i.toString(36).padStart(25, '0')}`, kind: rnd() < .86 ? 'concept' : 'note', title: `${W[Math.floor(rnd() * W.length)]} ${W[Math.floor(rnd() * W.length)].toLowerCase()} ${i}`, folder_ids: [`f${t % 4}`], degree: 0, hub: false }; });
  const link = (a, b) => { const k = a < b ? `${a}-${b}` : `${b}-${a}`; if (a === b || seen.has(k)) return; seen.add(k); deg[a]++; deg[b]++; bag[a % topics].push(a); bag[b % topics].push(b); edges.push({ source: nodes[a].id, target: nodes[b].id, kind: 'link', cross_folder: nodes[a].folder_ids[0] !== nodes[b].folder_ids[0], page_id: nodes[a].id, block_id: `b${edges.length.toString(36).padStart(7, '0')}` }); };
  for (let i = 1; i < count; i++) for (let j = 0; j < perNode; j++) { const pool = rnd() < .93 ? bag[i % topics] : bag[Math.floor(rnd() * topics)]; link(i, pool[Math.floor(rnd() * pool.length)]); }
  const sorted = [...deg].sort((a, b) => b - a), top = sorted[Math.max(Math.floor(count / 10) - 1, 0)];
  nodes.forEach((n, i) => { n.degree = deg[i]; n.hub = deg[i] >= 6 || (deg[i] >= 3 && deg[i] >= top); });
  return { nodes, edges };
}

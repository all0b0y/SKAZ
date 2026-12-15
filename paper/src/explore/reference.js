// Supplied R053 src/js/explore.js, scale and relevance indicators.
export const X0 = 1880, X1 = 1990, X2 = 2026;
export const xOf = (y, w) => (y <= X1 ? ((y - X0) / (X1 - X0)) * 0.22 : 0.22 + ((y - X1) / (X2 - X1)) * 0.78) * w;
export const relDots = (r) => `<span class="x-rel" aria-label="Relevance ${typeof r !== 'number' ? 'unknown' : Math.round(r * 100) + '%'}">${Array.from({ length: 5 }, (_, k) => `<i${k < Math.round(r * 5) ? ' class="on"' : ''}></i>`).join('')}</span>`;
export const filters = [
  ['all', 'All', 'compass'],
  ['search', 'Your search', 'search'],
  ['chat', 'From chats', 'message-circle'],
  ['wiki', 'Wiki gaps', 'book-open'],
];

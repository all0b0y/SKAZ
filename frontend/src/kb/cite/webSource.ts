import type { KbWebCitePart } from '../../api/kb/types.gen';

// Electron shell.openExternal accepts up to 2081 characters on Windows, including the page address.
const MAX_EXTERNAL = 2081;

// Commas and hyphens have special meaning inside a text fragment directive.
function encodeText(text: string): string {
  return encodeURIComponent(text).replaceAll('-', '%2D');
}

function textFragment(text: string, budget: number): string {
  const full = encodeText(text);
  if (full.length <= Math.min(budget, 1000)) { return full; }
  // A start/end range selects the whole paragraph. Use word boundaries even in scripts without spaces.
  const words = Array.from(new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)).filter((s) => s.isWordLike);
  for (let n = Math.min(8, Math.floor(words.length / 2)); n > 0; n--) {
    const start = words[n - 1];
    const end = words[words.length - n];
    if (!start || !end) { continue; }
    const range = `${encodeText(text.slice(0, start.index + start.segment.length))},${encodeText(text.slice(end.index))}`;
    if (range.length <= budget) { return range; }
  }
  return full;
}

/** Build a deep link from the server's words. Keep the page's own anchor as a fallback. */
export function webSource(part: KbWebCitePart) {
  try {
    const page = new URL(part.url);
    if (!['http:', 'https:'].includes(page.protocol) || page.username || page.password) { return null; }
    const text = part.text.trim().replaceAll(/\s+/g, ' ');
    if (!text) { return null; }
    page.hash = page.hash.slice(1).split(':~:')[0] ?? '';
    const prefix = `${page.href}${page.hash ? '' : '#'}:~:text=`;
    const href = prefix + textFragment(text, MAX_EXTERNAL - prefix.length);
    // Never truncate an address or split a percent escape. The full link remains available for copying.
    const openHref = href.length <= MAX_EXTERNAL ? href : page.href.length <= MAX_EXTERNAL ? page.href : null;
    return { site: page.hostname, title: part.title.trim() || page.hostname, href, openHref };
  } catch {
    return null;
  }
}

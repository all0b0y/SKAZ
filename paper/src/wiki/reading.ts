import type { KbFragment, KbParagraphRepeat } from '../types';

// A source fragment can support more than one paragraph of notes. Never fold
// it when even one of those paragraphs still has something new to say.
export function knownParagraphs(rows: Array<KbParagraphRepeat>) {
  const known = new Map<number, string>();
  const mixed = new Set<number>();
  for (const row of rows) {
    for (const seg of row.fragment_ids) {
      if (row.fully_repeated) {known.set(seg, row.wiki_refs[0]?.title || '');}
      else {mixed.add(seg);}
    }
  }
  mixed.forEach(seg => known.delete(seg));
  return known;
}

export function newSection(
  fragments: ReadonlyArray<Pick<KbFragment, 'role'|'seg'|'text'>>, known: ReadonlyMap<number,string>,
) {
  let section = 0, title = '';
  for (const f of fragments) {
    if (f.role === 'heading') {section++; title = f.text.trim();}
    else if (title && f.role === 'paragraph' && !known.has(f.seg)) {
      return 'New here: section ' + section + ', «' + title + '»';
    }
  }
}

export function archiveUrl(raw: string | null) {
  if (!raw || !URL.canParse(raw)) {return;}
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {return;}
  return 'https://web.archive.org/web/*/' + url.origin + url.pathname;
}

import { describe, expect, it } from 'vitest';
import type { KbParagraphRepeat } from '../types';
import { archiveUrl, knownParagraphs, newSection } from './reading';

function match(fragment_ids: Array<number>, fully_repeated: boolean): KbParagraphRepeat {
  return {
    paragraph_id: 'p1', fragment_ids, fully_repeated, repeated_statements:1, total_statements:fully_repeated?1:2,
    wiki_refs:[{page_id:'p2', title:'Prior topic'}], from_materials:[],
  };
}

describe('reading an existing source', () => {
  it('a partially new claim wins over a complete match on the same source fragment', () => {
    for (const rows of [[match([8,9],true),match([9],false)],[match([9],false),match([8,9],true)]]) {
      const known = knownParagraphs(rows);
      expect([...known.keys()]).toEqual([8]);
      expect(known.get(8)).toBe('Prior topic');
    }
  });

  it('describes an unseen section only when an actual heading precedes the new text', () => {
    const known = knownParagraphs([match([2],true)]);
    const fragments = [
      {role:'heading', seg:1, text:'Background'}, {role:'paragraph',seg:2,text:'Read elsewhere'},
      {role:'heading',seg:3,text:'Examples'}, {role:'paragraph',seg:4,text:'A new example'},
    ] as const;
    expect(newSection(fragments, known)).toBe('New here: section 2, «Examples»');
    expect(newSection(fragments.slice(0,2), known)).toBeUndefined();
    expect(newSection(fragments.slice(3), known)).toBeUndefined();
  });

  it('only builds archive links for web addresses and never forwards credentials or search data', () => {
    expect(archiveUrl('https://example.org/page?q=sample#part')).toBe('https://web.archive.org/web/*/https://example.org/page');
    expect(archiveUrl('https://user@example.org/test')).toBeUndefined();
    expect(archiveUrl('file:///test')).toBeUndefined();
    expect(archiveUrl('broken')).toBeUndefined();
  });
});

import type { ReactNode } from 'react';
import type { PaperLinks } from '../chats/beside';
import { markAt } from '../shared/liveMarkdown';
import type { KbFinding } from '../types';

/** «MemGPT» in «MemGPT: Towards LLMs as Operating Systems». An ordinary word before a colon is not a name. */
export function shortName(title: string) {
  const head = /^([^:]{3,28}):\s/.exec(title)?.[1]?.trim();
  return head && !head.includes(' ') && /[\p{Lu}\d].*[\p{Lu}\d]/u.test(head) ? head : undefined;
}
/** What a button says: the title up to its colon, since the rest is cut off anyway. The whole title is in the hint. */
export function titleHead(title: string) {
  return /^([^:]{3,40}):\s/.exec(title)?.[1]?.trim() ?? title;
}
export function paperNames(papers: ReadonlyArray<{ work: Pick<KbFinding['work'], 'id' | 'title'> }>): PaperLinks['names'] {
  return papers.flatMap(({ work }) => {
    const short = shortName(work.title);
    return [{ id: work.id, name: work.title, title: work.title }, ...(short ? [{ id: work.id, name: short, title: work.title }] : [])];
  }).filter(row => row.name.length > 2).sort((a, b) => b.name.length - a.name.length);
}

const escaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
/** Puts a button in place of every known paper that an answer names. */
export function withPapers(text: string, marks: Array<ReactNode>, { names, open }: PaperLinks) {
  if (!names.length) {return text;}
  const known = new Map(names.map(row => [row.name.toLowerCase(), row]));
  const any = new RegExp(`(?<![\\p{L}\\p{N}_/-])(?:${names.map(row => escaped(row.name)).join('|')})(?![\\p{L}\\p{N}_/-])`, 'giu');
  return text.replaceAll(any, found => {
    const paper = known.get(found.toLowerCase());
    // «Memory» in a sentence is not the paper called MEMORY.
    if (!paper || (paper.name !== paper.title && found !== paper.name)) {return found;}
    return markAt(marks.push(<button type="button" className="x-name" title={paper.title} onClick={() => open(paper.id)}>
      <span>{titleHead(paper.title)}</span></button>) - 1);
  });
}

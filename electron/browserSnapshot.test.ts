import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import snapshot from './browserSnapshot.js?raw';

function project(url: string, html: string) {
  const dom = Reflect.get(globalThis, 'document') as {
    implementation: { createHTMLDocument(title: string): { body: { innerHTML: string } } };
  };
  const doc = dom.implementation.createHTMLDocument('Sample');
  doc.body.innerHTML = html;
  return runInNewContext(snapshot, { document: doc, location: new URL(url), URL }) as {
    links: { title: string; url: string }[];
    pending: boolean;
  };
}

it('finds an exact paper title below the link cap and otherwise preserves ordering', () => {
  const papers = [...Array.from({ length: 36 }, (_, i) => 'Related ' + i), 'A: Title'].map((title, i) =>
    '<div class="arxiv-result"><span class="title">' + title + '</span>'
    + '<span class="list-title"><a href="/abs/' + i + '">id</a></span></div>',
  ).join('');
  const url = 'https://arxiv.org/search/?query=%22A+Title%22&searchtype=';
  const { links } = project(url + 'title', papers);
  expect(links).toHaveLength(24);
  expect(links[0]).toEqual({ title: 'A: Title', url: 'https://arxiv.org/abs/36' });
  expect(links[1]?.title).toBe('Related 0');
  expect(project(url + 'all', papers).links[0]?.title).toBe('Related 0');
});

it('returns public search hits and skips navigation, hidden, credentialed and duplicate links', () => {
  const url = 'https://duckduckgo.com/?q=trees';
  const hit = '<a class="result__a" href="https://example.org/trees">Trees</a>';
  const snapshotData = project(url, '<nav>' + hit + '</nav><div hidden>' + hit + '</div>'
    + '<a class="result__a" href="https://name@example.org/tree">Skip</a>' + hit + hit);
  expect(snapshotData.links).toEqual([{ title: 'Trees', url: 'https://example.org/trees' }]);
  expect(snapshotData.pending).toBe(false);
  expect(project(url, '<main>Loading</main>').pending).toBe(true);
});

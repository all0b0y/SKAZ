import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import snapshot from './browserSnapshot.js?raw';

// This suite uses Vitest's jsdom environment. The Electron project has no DOM lib.
declare const document: {
  implementation: { createHTMLDocument(title: string): {
    body: { innerHTML: string };
    querySelector(selector: string): { attachShadow(options: { mode: 'open' }): { innerHTML: string } } | null;
  } };
};

type Link = { title: string; url: string };

function isLink(value: unknown): value is Link {
  return !!value && typeof value === 'object' && 'title' in value && typeof value.title === 'string'
    && 'url' in value && typeof value.url === 'string';
}

function project(url: string, html: string, results?: string) {
  const doc = document.implementation.createHTMLDocument('Sample');
  doc.body.innerHTML = html;
  if (results) {
    const search = doc.querySelector('mdn-site-search');
    if (!search) { throw new Error('Missing search component'); }
    search.attachShadow({ mode: 'open' }).innerHTML = results;
  }
  const result: unknown = runInNewContext(snapshot, { document: doc, location: new URL(url), URL });
  if (!result || typeof result !== 'object' || !('pending' in result) || typeof result.pending !== 'boolean'
    || !('links' in result) || !Array.isArray(result.links) || !result.links.every(isLink)) {
    throw new Error('Malformed browser projection');
  }
  return { links: result.links, pending: result.pending };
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

it('reads MDN search headings from its open shadow root without collecting unrelated links', () => {
  const url = 'https://developer.mozilla.org/en-US/search?q=JavaScript';
  const html = '<mdn-site-search></mdn-site-search>';
  const results = '<h2><a href="/en-US/docs/Web/JavaScript">JavaScript</a></h2><a href="/unrelated">Other</a>';
  expect(project(url, html, results)).toEqual({
    links: [{ title: 'JavaScript', url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript' }],
    pending: false,
  });
  expect(project('https://example.org/search', html, results).links).toEqual([]);
});

// Found live on 28 December 2026. The page never gets results, so waiting for them only wastes the user's time.
it('names the human check of DuckDuckGo instead of waiting for results', () => {
  const doc = document.implementation.createHTMLDocument('MIT at DuckDuckGo');
  doc.body.innerHTML = '<main>Loading</main>';
  const search = { document: doc, location: new URL('https://duckduckgo.com/?q=MIT'), URL };
  expect(runInNewContext(snapshot, search)).toMatchObject({ pending: true, check: false });
  doc.body.innerHTML = '<div class="anomaly-modal__mask"><div class="anomaly-modal__modal" data-testid="anomaly-modal">'
    + '<div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></div></div>';
  expect(runInNewContext(snapshot, search)).toMatchObject({ pending: false, check: true, links: [] });
  expect(runInNewContext(snapshot, { ...search, location: new URL('https://example.org/article') })).toMatchObject({ check: false });
});

import { useState } from 'react';
import type { KbBlock, KbPageRef } from '../../api/kb/types.gen';
import { SourceMarks } from '../cite/SourceMarks';
import { PAGE_KIND_LABEL } from '../document/parts';
import { plural, readableBlockText, relativeTime } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useLibrary, useServices, useUi } from '../state/context';
import { WIKI_KINDS } from '../state/prefs';
import type { WikiKind } from '../state/prefs';
import { Banner, Button, IconButton, Modal, Spinner } from '../ui';
import { PageControls, useCursorPage } from '../ui/cursorPage';
import './wiki.css';

export type PageSection = Exclude<WikiKind, 'deck' | 'test'>;
export const PAGE_SECTIONS = WIKI_KINDS.filter((kind): kind is PageSection => kind !== 'deck' && kind !== 'test');
export const KIND_LABEL: Record<PageSection, string> = {
  concept: 'Concepts', note: 'Notes', analysis: 'Analyses', folder: 'Folder overviews',
};

export function useCatalogue(kind: PageSection, revision: number, enabled: boolean) {
  const { client } = useServices();
  const root = useLibrary((s) => s.library?.root);
  return useCursorPage(JSON.stringify([root, kind]), revision, enabled,
    (cursor, limit) => client.call('GET /kb/wiki/catalog', { query: { kind, limit, ...cursor } }),
    (row) => ({ after_key: row.title, after_id: row.id }));
}

// The cursor lists only page references. Read details on demand instead of opening every file.
function PageDetails({ id }: { id: string }) {
  const { client } = useServices();
  const { state, reload } = useLoad(id, async () => {
    const path = { page_id: id };
    const [page, history] = await Promise.all([
      client.call('GET /kb/wiki/pages/{page_id}', { path }),
      client.call('GET /kb/wiki/pages/{page_id}/history', { path }),
    ]);
    return { page, author: history.versions[0]?.by };
  });
  if (state.load === 'error') {
    return <Banner tone="error" title="Couldn’t read the page." actions={<Button size="sm" onClick={reload}>Try again</Button>}>{state.error}</Banner>;
  }
  if (!state.value) { return <Spinner label="Reading page details" size="sm" />; }
  const { page, author } = state.value;
  return <div className="kb-wpage-path">
    <span>{plural(page.sources.length, 'source')}</span>
    <span>{plural(page.related.length, 'related page')}</span>
    <span>{plural(page.mentioned_in.length, 'incoming link')}</span>
    {page.updated_at && <span>Updated {relativeTime(page.updated_at)}</span>}
    {author && <span>by {author === 'user' ? 'you' : 'the agent'}</span>}
  </div>;
}

function CatalogueRow({ page, open }: { page: KbPageRef; open: () => void }) {
  const [expanded, setExpanded] = useState(false);
  return <>
    <tr>
      <th scope="row"><button type="button" onClick={open}>{page.title}</button></th>
      <td>{PAGE_KIND_LABEL[page.kind]}</td>
      <td><IconButton size="sm" label={`Details for ${page.title}`} icon="chevronDown" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)} /></td>
    </tr>
    {expanded && <tr><td colSpan={3}><PageDetails id={page.id} /></td></tr>}
  </>;
}

function CatalogueSection({ kind, onClose }: { kind: PageSection; onClose?: () => void }) {
  const revision = useLibrary((s) => s.revision);
  const data = useCatalogue(kind, revision, true);
  const openDocument = useUi((s) => s.openDocument);
  return <tbody>
    {data.rows.map((page) => <CatalogueRow key={page.id} page={page}
      open={() => { onClose?.(); openDocument({ type: 'page', id: page.id }); }} />)}
    {data.loading && <tr><td colSpan={3}><Spinner size="sm" label={`Reading ${KIND_LABEL[kind]}`} /></td></tr>}
    {data.error && <tr><td colSpan={3}><Banner tone="error" title={`Couldn’t load ${KIND_LABEL[kind]}.`}
      actions={<Button size="sm" onClick={data.reload}>Try again</Button>}>{data.error}</Banner></td></tr>}
    {data.loaded && !data.rows.length && <tr><td colSpan={3}>No {KIND_LABEL[kind].toLowerCase()} yet</td></tr>}
    {(data.hasNext || data.number > 1) && <tr><td colSpan={3}><PageControls label={KIND_LABEL[kind]} page={data} /></td></tr>}
  </tbody>;
}

export function WikiOverview() {
  const { client } = useServices();
  const root = useLibrary(s => s.library?.root);
  const revision = useLibrary(s => s.revision);
  const { state } = useLoad(JSON.stringify([root, revision]), () => client.call('GET /kb/wiki/catalog/counts'));
  const total = PAGE_SECTIONS.reduce((n, kind) => n + (state.value?.[kind] ?? 0), 0);
  return <section aria-label="Wiki catalogue" data-pane="center" className="kb-center kb-section-home kb-wcatalog">
    <div>
      <h1>Wiki</h1>
      {state.value && <p>{plural(total, 'page')}</p>}
      <CatalogueTable counts={state.value ?? undefined} />
    </div>
  </section>;
}

export function Catalogue({ initial, onClose }: { initial?: PageSection; onClose: () => void }) {
  return <Modal open className="kb-wcatalog" title="All pages" onClose={onClose}>
    <CatalogueTable initial={initial} onClose={onClose} />
  </Modal>;
}

function CatalogueTable({ initial, onClose, counts }: {
  initial?: PageSection; onClose?: () => void; counts?: Record<string, number>;
}) {
  const [selected, setSelected] = useState(initial);
  const kinds = selected ? [selected] : PAGE_SECTIONS.filter(kind => !counts || counts[kind]);
  return <>
    <div className="kb-wcatalog__kinds" role="group" aria-label="Kinds">
      <Button size="sm" aria-pressed={!selected} onClick={() => setSelected(undefined)}>All</Button>
      {PAGE_SECTIONS.map((kind) => <Button key={kind} size="sm" aria-pressed={selected === kind}
        aria-label={onClose ? undefined : 'Filter by ' + KIND_LABEL[kind]}
        onClick={() => setSelected(kind)}>{KIND_LABEL[kind]}{counts && <span aria-hidden="true">{counts[kind] ?? 0}</span>}</Button>)}
    </div>
    <div className="kb-wcatalog__list">
      <table aria-label="Wiki pages" className="kb-wtable">
        <thead><tr><th>Page</th><th>Kind</th><th>Details</th></tr></thead>
        {!kinds.length && <tbody><tr><td colSpan={3}>The wiki is empty. Add materials to start building it.</td></tr></tbody>}
        {kinds.map((kind) => <CatalogueSection key={kind} kind={kind} onClose={onClose} />)}
      </table>
    </div>
  </>;
}

/** Report citation availability. A link or a quote alone cannot establish that a claim is true. */
export function PageClaims({ blocks, disputed }: { blocks: Array<KbBlock>; disputed?: Set<string> }) {
  const claims = blocks.filter((b) => b.kind === 'from_source' && b.citations.length > 0);
  if (!claims.length) { return null; }
  return <section className="wk-sec" aria-label="At a glance">
    <div className="wk-sec__h"><h2>At a glance</h2><span className="t-meta">{plural(claims.length, 'claim')} · every one cited</span></div>
    <table className="tbl wk-facts" aria-label="Cited claims">
      <thead><tr><th>Claim</th><th>What the sources say</th><th>Sources</th><th>Status</th></tr></thead>
      <tbody>{claims.map((b) => {
        const text = readableBlockText(b.text);
        const label = text.match(/^\*\*(.+?)\*\*/u)?.[1] ?? b.section ?? text.split(/[.!?]\s/u)[0];
        const quotes = [...new Set(b.citations.flatMap((c) => c.quote ? [c.quote] : []))];
        return <tr key={b.id} data-block-id={`claim:${b.id}`} data-target-key={`claim:${b.id}`}>
          <td><b>{label}</b></td>
          <td>{quotes.length ? quotes.join(' · ') : 'See passage'}</td>
          <td><SourceMarks citations={b.citations} /></td>
          <td><span className="wk-st" data-tone={disputed?.has(b.id) ? 'danger' : b.citations.every(c => c.available) ? 'ok' : 'line'}><i />
            {disputed?.has(b.id) ? 'Disputed' : b.citations.every(c => c.available) ? 'Cited' : 'Source missing'}</span></td>
        </tr>;
      })}</tbody>
    </table>
  </section>;
}

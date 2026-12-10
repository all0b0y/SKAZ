import { useEffect, useId, useRef, useState } from 'react';
import type { KbPageRef, KbSnippetPart } from '../../api/kb/types.gen';
import { PageControls, useCursorPage } from '../ui/cursorPage';
import type { PageKind } from '../api/names';
import { Banner, Button, EmptyState, Icon, Spinner } from '../ui';
import { PAGE_KIND_ICON } from '../document/parts';
import { useLoad } from '../document/useLoad';
import { useLibrary, usePrefs, useServices, useUi } from '../state/context';
import { WIKI_KINDS } from '../state/prefs';
import type { WikiKind } from '../state/prefs';
import { ActiveTab } from '../ui/ActiveTab';
import type { TabVariant } from '../ui/ActiveTab';
import type { WikiFileName } from '../state/document';
import { errorText } from '../api/client';
import { Snippet } from '../ui/Highlight';
import { SelectionCheckbox } from '../ui/listSelection';
import type { ListSelection } from '../ui/listSelection';
import { usePageSelection } from './pageBatch';
import type { DragRowProps } from '../materials/materialBatch';
import { WikiTermsButton } from './WikiTermsButton';
import { useListEntrance } from '../fx/listEntrance';
import { HalftoneArt } from '../fx/halftone/HalftoneArt';

interface Hit {
  key: string;
  pageId: string;
  blockId: string | null;
  kind: PageKind;
  title: string;
  snippet: Array<KbSnippetPart> | null;
}

/**
 * The wiki panel's search (B20): pages by title or alias first, then pages by text (the index's
 * FTS matches, one row per page with the first matching passage). ↑/↓ move, Enter opens, Esc
 * clears; the field keeps focus while the list is browsed.
 */
function WikiSearch() {
  const { client } = useServices();
  const openDocument = useUi((s) => s.openDocument);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Array<Hit> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();
  const q = query.trim();
  const [previous, setPrevious] = useState(q);
  if (previous !== q) {
    setPrevious(q);
    if (!q) { setHits(null); setError(null); }
  }

  useEffect(() => {
    if (!q) { return undefined; }
    let live = true;
    const timer = window.setTimeout(() => {
      client.call('GET /kb/search', { query: { q, limit: 20 } }).then((r) => {
        if (!live) {
          return;
        }
        const out: Array<Hit> = [];
        const seen = new Set<string>();
        for (const p of r.pages) {
          if (seen.has(p.id)) {
            continue;
          }
          seen.add(p.id);
          out.push({ key: `p-${p.id}`, pageId: p.id, blockId: null, kind: p.kind, title: p.title,
            snippet: p.matched_alias ? [{ text: p.matched_alias, match: true }] : null });
        }
        for (const b of r.blocks) {
          if (seen.has(b.page_id)) {
            continue;
          }
          seen.add(b.page_id);
          out.push({ key: `b-${b.page_id}`, pageId: b.page_id, blockId: b.block_id, kind: b.page_kind, title: b.page_title, snippet: b.snippet });
        }
        setHits(out);
        setActive(0);
        setError(null);
      }, (error_: unknown) => { if (live) { setHits([]); setError(errorText(error_)); } });
    }, 180);
    return () => { live = false; window.clearTimeout(timer); };
  }, [client, q]);

  useEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, hits, listId]);

  const open = (hit: Hit) => openDocument({ type: 'page', id: hit.pageId, block_id: hit.blockId });
  const list = hits ?? [];
  return (
    <div className="kb-wsearch">
      <div className="kb-settings__search kb-wsearch__field">
        <Icon name="search" size={14} />
        <input ref={inputRef} type="search" placeholder="Search the wiki" aria-label="Search the wiki" value={query}
          role="combobox" aria-expanded={hits !== null} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={hits && list[active] ? `${listId}-${active}` : undefined}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && list.length) { e.preventDefault(); setActive((i) => (i + 1) % list.length); }
            else if (e.key === 'ArrowUp' && list.length) { e.preventDefault(); setActive((i) => (i - 1 + list.length) % list.length); }
            else if (e.key === 'Enter' && list[active]) { e.preventDefault(); open(list[active]); }
            else if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); }
          }} />
      </div>
      {hits !== null && (
        <>
          <ul className="kb-list kb-wsearch__list" id={listId} role="listbox" aria-label="Wiki pages found">
            {list.map((hit, i) => (
              <li key={hit.key} id={`${listId}-${i}`} role="option" aria-selected={i === active}
                className={`kb-row kb-wsearch__hit${i === active ? ' is-active' : ''}`}
                onMouseEnter={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => open(hit)}>
                <Icon name={PAGE_KIND_ICON[hit.kind]} size={16} className="kb-row__icon" />
                <span className="kb-row__text">
                  <span className="kb-wsearch__title">{hit.title}</span>
                  {hit.snippet && <span className="kb-wsearch__snippet"><Snippet parts={hit.snippet} /></span>}
                </span>
              </li>
            ))}
          </ul>
          <p className={error ? 'kb-inline-error kb-inline-error--flat' : 'kb-side__note'} role="status">
            {error ?? (list.length === 0 ? `No pages match “${q}”.` : list.length === 1 ? '1 page' : `${list.length} pages`)}
          </p>
        </>
      )}
    </div>
  );
}

const FILES: ReadonlyArray<{ name: WikiFileName; label: string }> = [
  { name: 'index', label: 'Index' },
  { name: 'log', label: 'Log' },
];

/** Decks and tests are not wiki pages (N4-7): `StudyShelf` lists them. */
type PageSection = Exclude<WikiKind, 'deck' | 'test'>;
const PAGE_SECTIONS = WIKI_KINDS.filter((kind): kind is PageSection => kind !== 'deck' && kind !== 'test');

const LABEL: Record<PageSection, string> = {
  concept: 'Concepts',
  note: 'Notes',
  analysis: 'Analyses',
  folder: 'Folder overviews',
};

/**
 * How the page open in the document panel is marked in the lists: a soft tile moved by a plain
 * crossfade (DESIGN-SYSTEM.md decision 28: the bridge is for chats only — it runs toward the centre
 * sheet, while a page opens in the document panel on the right).
 */
export const PAGE_TAB: TabVariant = 'soft';

/** How pages of each kind appear, said where the list is empty (QA C24). */
const EMPTY_HINT: Record<PageSection, string> = {
  concept: 'Concepts appear as materials are added to the wiki.',
  note: 'Each material added to the wiki gets its notes here.',
  analysis: 'Save a chat answer to the wiki (“Save to wiki” under the answer) to keep it here.',
  folder: 'A folder gets its overview once its materials are in the wiki.',
};

/** The page open in the document panel, if any. */
function useOpenPageId(): string | null {
  return useUi((s) => (s.right?.kind === 'doc' && s.right.target.type === 'page' ? s.right.target.id : null));
}

function PageRow({ page, sel, drag }: { page: KbPageRef; sel: ListSelection; drag: DragRowProps }) {
  const openDocument = useUi((s) => s.openDocument);
  const current = useUi((s) => s.right?.kind === 'doc' && s.right.target.type === 'page' && s.right.target.id === page.id);
  return (
    <li {...sel.rowProps(page.id)} {...drag} data-entrance={page.id}>
      <div role="gridcell">
        <button type="button" className={`kb-row kb-row--tabbed${current ? ' is-current' : ''}`} aria-current={current ? 'true' : undefined}
          data-tab-key={page.id} onClick={() => openDocument({ type: 'page', id: page.id })}>
          <SelectionCheckbox checked={sel.selected.has(page.id)} />
          <Icon name={PAGE_KIND_ICON[page.kind]} size={16} className="kb-row__icon" />
          <span className="kb-row__text">{page.title}</span>
        </button>
      </div>
    </li>
  );
}

/** Pages that can be selected several at once (0.3.1 F4): compact bar, ⌘/ keys, drag to the chat field. */
type PageSelection = Pick<ReturnType<typeof usePageSelection>, 'sel' | 'dragProps'>;

function PageList({ pages, labelledBy, sel, dragProps }: {
  pages: Array<KbPageRef>; labelledBy: string;
} & PageSelection) {
  const host = useRef<HTMLDivElement | null>(null);
  const openId = useOpenPageId();
  return (
    <div className="kb-sellist kb-tabhost" ref={host}>
      <ActiveTab host={host} activeKey={openId} variant={PAGE_TAB} />
      <ul className="kb-list" {...sel.gridProps} aria-labelledby={labelledBy}>
        {pages.map((p) => <PageRow key={p.id} page={p} sel={sel} drag={dragProps(p)} />)}
      </ul>
    </div>
  );
}

/**
 * One kind of page as a section that folds in place (decisions 24 «Wiki», 27): a header row —
 * chevron, name, count — over that kind's flat page list. The fold is kept per kind in prefs. A
 * folded body stays mounted (the rows keep their identity) but is inert. An open section with no
 * pages says how pages of its kind appear — unless the whole wiki is empty (`wikiEmpty`): then the
 * panel's one «The wiki is empty» says it (FIX1 R6).
 */
function useSection(kind: PageSection, revision: number) {
  const { client } = useServices();
  const open = usePrefs((s) => s.wikiOpen[kind]);
  const root = useLibrary((s) => s.library?.root);
  return useCursorPage(JSON.stringify([root, kind]), revision, open,
    (cursor, limit) => client.call('GET /kb/wiki/catalog', { query: { kind, limit, ...cursor } }),
    (row) => ({ after_key: row.title, after_id: row.id }));
}

function KindSection({ kind, window, count, wikiEmpty, sel, dragProps }: {
  kind: PageSection; window: ReturnType<typeof useSection>; count: number; wikiEmpty: boolean;
} & PageSelection) {
  const { prefs } = useServices();
  const open = usePrefs((s) => s.wikiOpen[kind]);
  const labelId = `kb-wiki-kind-${kind}`;
  const bodyId = `kb-wiki-body-${kind}`;
  const label = LABEL[kind];
  return (
    // A plain group, not a <section aria-labelledby>: six region landmarks inside the Wiki region would
    // be noise (FIX1 R8); the header button and the grid (aria-labelledby) carry the kind's name.
    <div className="kb-wfold" data-kind={kind}>
      <h3 className="kb-wfold__head" data-entrance="">
        <button type="button" className="kb-row kb-wfold__toggle" data-sel-keep="" aria-expanded={open} aria-controls={bodyId}
          onClick={() => prefs.getState().setWikiOpen(kind, !open)}>
          <Icon name="chevronRight" size={14} className={`kb-wfold__chev${open ? ' is-open' : ''}`} />
          <span className="kb-row__text kb-wfold__label" id={labelId}>{label}</span>
          <span className="kb-row__count">{count}</span>
        </button>
      </h3>
      <div className={`kb-fold${open ? ' is-open' : ''}`} id={bodyId} data-open={open ? 'true' : 'false'}>
        <div className="kb-fold__in" {...(open ? {} : { inert: '' })}>
          {open && window.loading && !window.loaded && <Spinner size="sm" label={`Loading ${label}`} />}
          {open && window.error && <Banner tone="error" title={`Couldn’t load ${label.toLowerCase()}.`} actions={<Button size="sm" onClick={window.reload}>Try again</Button>}>{window.error}</Banner>}
          {window.rows.length > 0 && <PageList pages={window.rows} labelledBy={labelId} sel={sel} dragProps={dragProps} />}
          {open && window.loaded && count === 0 && !wikiEmpty && <EmptyState icon="wiki" title={`No ${label.toLowerCase()} yet`} compact>{EMPTY_HINT[kind]}</EmptyState>}
          {open && <PageControls label={label} page={window} />}
        </div>
      </div>
    </div>
  );
}


/** Side panel "Wiki" (v39): search, kind sections that fold in place, the graph, Index / Log, recently opened pages. */
export function WikiSide() {
  const { client } = useServices();
  const openDocument = useUi((s) => s.openDocument);
  const openKinds = usePrefs((s) => s.wikiOpen);
  const openGraph = useUi((s) => s.openGraph);
  const graphOpen = useUi((s) => s.right?.kind === 'graph');
  const recent = useUi((s) => s.recentPages);
  const openWikiFile = useUi((s) => s.openWikiFile);
  const fileOpen = useUi((s) => (s.right?.kind === 'wikifile' ? s.right.name : null));
  const root = useLibrary((s) => s.library?.root);
  const { state, reload } = useLoad(`wiki-counts:${root}`, () => client.call('GET /kb/wiki/catalog/counts'));
  // A page renamed or deleted (or anything else that reloads the library) shows here too.
  const revision = useLibrary((s) => s.revision);
  const seen = useRef(revision);
  useEffect(() => { if (seen.current !== revision) { seen.current = revision; reload(); } }, [revision, reload]);
  const sections = { concept: useSection('concept', revision), note: useSection('note', revision),
    analysis: useSection('analysis', revision), folder: useSection('folder', revision) };
  const pages = PAGE_SECTIONS.flatMap((kind) => sections[kind].rows);
  const byId = new Map(pages.map((p) => [p.id, p]));
  const missing = recent.filter((id) => !byId.has(id)).join(',');
  const prior = useLoad(missing ? JSON.stringify([root, revision, missing]) : null,
    () => client.call('GET /kb/wiki/catalog', { query: { ids: missing } }));
  for (const p of prior.state.value ?? []) { if (!byId.has(p.id)) { byId.set(p.id, p); } }
  const recentPages = recent.map((id) => byId.get(id)).filter((p): p is KbPageRef => Boolean(p));
  const wikiEmpty = !!state.value && !Object.values(state.value).some(Boolean);
  const visible = [...PAGE_SECTIONS.flatMap((kind) => openKinds[kind] ? sections[kind].rows : []), ...recentPages];
  const unique = [...new Map(visible.map((p) => [p.id, p])).values()];
  const sets = [{ id: 'all', label: 'All', ids: unique.map((p) => p.id) },
    ...PAGE_SECTIONS.filter((kind) => openKinds[kind]).map((kind) => ({ id: kind, label: LABEL[kind],
      ids: unique.flatMap((p) => p.kind === kind ? [p.id] : []) }))];
  const { sel, overlays, dragProps } = usePageSelection({ pages: unique, sets,
    onOpen: (id) => openDocument({ type: 'page', id }) });
  // AnimatedList (stage 6): the rows enter once, on the first load; a page added later fades in alone.
  useListEntrance('wiki', sel.listRef, state.value !== null, pages.map((p) => p.id));

  if (state.load === 'loading' && !state.value) {
    return <div className="kb-side__wait"><Spinner label="Reading the wiki" /></div>;
  }
  if (state.load === 'error' && !state.value) {
    return (
      <div className="kb-side__pad">
        <Banner tone="error" title="Couldn’t read the wiki." actions={<Button size="sm" icon="retry" onClick={reload}>Try again</Button>}>{state.error}</Banner>
      </div>
    );
  }

  return (
    <div className="kb-side__scroll" {...sel.listProps}>
      <WikiSearch />
      <div className="kb-subhead kb-subhead--row" data-entrance="">
        <h3 className="kb-subhead__text" id="kb-wiki-sections">Sections</h3>
        <WikiTermsButton size="sm" placement="bottom-start" />
      </div>
      {PAGE_SECTIONS.map((kind) => (
        <KindSection key={kind} kind={kind} window={sections[kind]} count={state.value?.[kind] ?? 0}
          wikiEmpty={wikiEmpty} sel={sel} dragProps={dragProps} />
      ))}
      <ul className="kb-list kb-wiki-more" aria-label="More of the wiki">
        <li data-entrance="">
          <button type="button" className={`kb-row${graphOpen ? ' is-current' : ''}`} onClick={() => openGraph()} aria-current={graphOpen ? 'true' : undefined}>
            <Icon name="graph" size={16} className="kb-row__icon" />
            <span className="kb-row__text">Graph of connections</span>
          </button>
        </li>
        {FILES.map((f) => (
          <li key={f.name} data-entrance="">
            <button type="button" className={`kb-row${fileOpen === f.name ? ' is-current' : ''}`} aria-current={fileOpen === f.name ? 'true' : undefined}
              title="SKAZ keeps Index and Log — they can’t be selected" onClick={() => openWikiFile(f.name)}>
              <Icon name="text" size={16} className="kb-row__icon" />
              <span className="kb-row__text">{f.label}</span>
            </button>
          </li>
        ))}
      </ul>
      {recentPages.length > 0 && (
        <>
          <h3 className="kb-subhead" id="kb-wiki-recent" data-entrance="">Recently opened</h3>
          <PageList pages={recentPages} labelledBy="kb-wiki-recent" sel={sel} dragProps={dragProps} />
        </>
      )}
      {overlays}
      {wikiEmpty && (
        <EmptyState icon="wiki" title="The wiki is empty" compact art={<HalftoneArt id="wiki" compact />}>
          Concepts, notes and analyses appear as materials are added to the wiki.
        </EmptyState>
      )}
    </div>
  );
}

/** Side panel "Graph": the graph opens on the right; here — the way back to it. */
export function GraphSide() {
  const openGraph = useUi((s) => s.openGraph);
  const graphOpen = useUi((s) => s.right?.kind === 'graph');
  return (
    <div className="kb-side__scroll">
      <button type="button" className={`kb-row kb-row--action${graphOpen ? ' is-current' : ''}`} onClick={() => openGraph()}>
        <Icon name="graph" size={16} className="kb-row__icon" />
        <span className="kb-row__text">{graphOpen ? 'Graph is open' : 'Open the graph'}</span>
      </button>
      <p className="kb-side__note">How concepts connect across your folders. Colour is the folder; rings mean a concept lives in several folders; dashed lines cross folders.</p>
    </div>
  );
}

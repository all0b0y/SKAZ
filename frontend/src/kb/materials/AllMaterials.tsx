import { PaperIcon } from '../paper/Icon';
import { Dropdown } from '../paper/Dropdown';
import { transition } from '../paper/transition';
import { useReducedMotion } from '../ui/motionLevel';
import { MaterialStats, readProgress, kindIcon } from './MaterialStats';
import { useMemo, useState } from 'react';
import type { KbEnginePause, KbMaterialSummary } from '../../api/kb/types.gen';
import type { KbWikiState } from '../api/names';
import { Banner, Button, EmptyState, Icon, IconButton, Spinner } from '../ui';
import { KIND_LABEL } from '../library/materialMeta';
import { Modal } from '../ui';
import { errorText } from '../api/client';
import { useInterval, useLoad } from '../document/useLoad';
import { useLibrary, usePrefs, useServices, useUi } from '../state/context';
import { SelectAllBox, SelectionCheckbox, SelectionHeader, SelectionHeaderProvider } from '../ui/listSelection';
import { useMaterialSelection } from './materialBatch';
import { StippleStrip } from '../fx/stipple';
import { MaterialDetails } from './MaterialDetails';
import { catalogPage } from './catalogPage';
import './catalog.css';
import { HalftoneArt } from '../fx/halftone/HalftoneArt';
import { AddToWiki } from '../material/AddToWiki';
import { ExploreReminder } from './ExploreReminder';
import { OlderMaterials } from './OlderMaterials';

import { DateFilter } from './DateFilter';
import { usePublicationIndex } from './publicationWindow';
import type { YearWindow } from './publicationWindow';
import { enginePauseText } from '../material/enginePause';
import { PAGE_SIZE, PageControls, useCursorPage } from '../ui/cursorPage';

type TypeFilter = 'all' | 'pdf' | 'book' | 'recordings' | 'documents' | 'images' | 'links' | 'text';
type Sort = 'newest' | 'oldest' | 'name';



const TYPE_OPTIONS: ReadonlyArray<{ value: TypeFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'pdf', label: 'PDF' },
  { value: 'book', label: 'Books' },
  { value: 'links', label: 'Web' },
  { value: 'recordings', label: 'Talks' },
  { value: 'text', label: 'Notes' },
  { value: 'documents', label: 'Documents' },
  { value: 'images', label: 'Images' },
];

const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();

/** "Today", "yesterday", else "11 Oct". */
export function addedLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) { return ''; }
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) { return 'today'; }
  if (diff === 1) { return 'yesterday'; }
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

/** Wiki column (decision 25): processing state honestly, no invented counts. */
export function WikiCell({ material, enginePause }: { material: KbMaterialSummary; enginePause?: KbEnginePause }) {
  type Shown = KbWikiState | 'reading' | 'unknown';
  // A package-1 backend has no wiki_state: show a dash, not a guess.
  const known = material.wiki_state as KbWikiState | undefined;
  const state: Shown = material.status === 'processing' || material.status === 'recording'
    ? 'reading' : material.status === 'failed' ? 'failed' : enginePause ? 'paused' : known ?? 'unknown';
  const view: Record<Shown, { icon: 'check' | 'close' | 'warning' | null; text: string; tone: string }> = {
    in_wiki: { icon: 'check', text: 'In wiki', tone: 'ok' },
    queued: { icon: null, text: 'Queued', tone: 'run' },
    processing: { icon: null, text: 'Adding…', tone: 'run' },
    reading: { icon: null, text: material.status === 'recording' ? 'Recording…' : 'Processing…', tone: 'run' },
    not_in_wiki: { icon: 'close', text: 'Not in wiki', tone: 'off' },
    failed: { icon: 'warning', text: 'Error', tone: 'err' },
    // C1-d: stopped at the material's wiki budget; Continue is on the material.
    paused: { icon: 'warning', text: 'Paused', tone: 'off' },
    unknown: { icon: null, text: '—', tone: 'off' },
  };
  const v = view[state];
  return (
    <span className={`kb-wk kb-wk--${v.tone}${v.tone === 'run' ? ' kb-wk--strip' : ''}`} title={enginePause ? enginePauseText(enginePause) : v.text}>
      <span className="kb-stx" aria-hidden="true">{v.icon && <Icon name={v.icon} size={11} />}</span>
      <span className="kb-wk__text">{v.text}</span>
      {/* Queued / Processing… / Recording…: no percentages exist, so an endless dot strip — instead of
          a spinner — laid UNDER the label without growing the row (materials.css .kb-wk--strip). */}
      {v.tone === 'run' && <StippleStrip />}
    </span>
  );
}

/** "All materials" over the centre (v11, decision 25): table by default, cards on demand. */
export function AllMaterials({ hidden }: { hidden: boolean }) {
  const { client, prefs, library } = useServices();
  const folders = useLibrary((s) => s.folders);
  const libraryCount = useLibrary((s) => s.materialTotal);
  const revision = useLibrary((s) => s.revision);
  const { ui } = useServices();
  const openedId = useUi((s) => s.docMaterialId);
  const setAddOpen = useUi((s) => s.setAddMaterialOpen);
  const [details, showDetails] = useState(false);
  const reduced = useReducedMotion();
  const [advanced, filtersOpen] = useState(false);
  const [type, setType] = useState<TypeFilter>('all');
  const folderId = useLibrary((s) => s.catalogFolder);
  const [sort, setSort] = useState<Sort>('newest');
  const layout = usePrefs((s) => s.materialView);
  const status = useLibrary((s) => s.catalogStatus);
  const search = useLibrary((s) => s.catalogSearch.trim().toLocaleLowerCase());
  const activeSearch = () => {
    const state = library.getState();
    return state.catalogStatus === status && state.catalogFolder === folderId
      && state.catalogSearch.trim().toLocaleLowerCase() === search;
  };
  const [selected, pick] = useState<string | null>(null);
  // N7-5: publication window ("Looking at 2024–2026"); materials with an unknown date are listed apart.
  const [pubWindow, setPubWindow] = useState<YearWindow | null>(null);
  const root = useLibrary((s) => s.library?.root);
  const dates = usePublicationIndex(pubWindow && !hidden ? JSON.stringify([root, revision]) : null);
  const enabled = !hidden && (!pubWindow || dates.state?.load === 'ready');
  const scope = JSON.stringify([root, type, folderId, status, search, sort, pubWindow]);
  const subtype = type === 'pdf' || type === 'book';
  const filters = { ...(subtype ? { kind: type } : { group: type }), folder_id: folderId || undefined, order: sort };
  const years = pubWindow && { year_from: pubWindow.from, year_to: pubWindow.to };
  const cursorOf = (m: KbMaterialSummary) => ({ after_key: sort === 'name' ? m.title : m.created_at, after_id: m.id });
  const page = useCursorPage(scope, revision, enabled, (cursor, limit) => catalogPage(client, status, search, activeSearch, {
    ...filters, ...cursor, limit, ...(years && { ...years, date_section: 'known' }),
  }), cursorOf);
  const unknown = useCursorPage(scope, revision, enabled && !!years, (cursor, limit) => catalogPage(client, status, search, activeSearch, {
    ...filters, ...years, ...cursor, limit, date_section: 'unknown',
  }), cursorOf);
  const counts = useLoad(enabled && years && !subtype && !search && status === 'all' ? JSON.stringify([scope, revision]) : null,
    async () => years ? client.call('GET /kb/materials/publication-counts', { query: { ...filters, ...years } }) : null);
  const gone = useLibrary((s) => s.gone);
  const rows = useMemo(() => enabled ? page.rows.filter((m) => !gone.includes(m.id)) : [], [page.rows, enabled, gone]);
  const selectedRow = rows.find((m) => m.id === selected);
  const choose = (id: string, detail: number) => {
    pick(id);
    if (detail !== 2) { return; }
    showDetails(false);
    void transition(() => {
      ui.getState().openDocument({ type: 'material', id }, { destination: 'target' });
      if (!ui.getState().docExpanded) { ui.getState().toggleDocExpanded(); }
    });
  };
  const pausedIds = rows.filter((m) => m.wiki_state === 'queued' || m.wiki_state === 'paused' || m.wiki_state === 'processing' || m.status === 'processing').map((m) => m.id);
  const jobs = useLoad(!hidden && pausedIds.length ? JSON.stringify([root, revision, pausedIds]) : null, async () =>
    (await Promise.all(pausedIds.map((id) => client.call('GET /kb/jobs', { query: { material_id: id } }).catch(() => [])))).flat());
  const enginePauses = useMemo(() => new Map((jobs.state.value ?? [])
    .flatMap((job) => job.material_id && job.engine_pause && (job.state === 'queued' || job.state === 'paused')
      ? [[job.material_id, job.engine_pause] as const] : [])), [jobs.state.value]);
  const processing = rows.find((m) => m.status === 'processing' || m.status === 'recording'
    || m.wiki_state === 'processing' || m.wiki_state === 'queued');
  const busy = !!processing
    || (pausedIds.length > 0 && [...enginePauses.values()].some((pause) => pause.retry_at !== null));
  const progress = processing && jobs.state.value?.find(j => j.material_id === processing.id && j.state === 'running');
  const percent = progress?.progress.parts_total ? Math.min(100, Math.round(progress.progress.parts_done / progress.progress.parts_total * 100)) : null;
  const reload = () => { page.reload(); if (pausedIds.length) { jobs.reload(); } };
  useInterval(busy && enabled && !page.loading, 3000, reload);
  const failedCount = rows.filter((m) => m.wiki_state === 'failed' && m.status !== 'failed').length;
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  /** H2: every material whose wiki job failed or was interrupted goes back in the queue, in one click. */
  const retryFailed = async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      await client.call('POST /kb/jobs/retry-failed');
      reload();
    } catch (error) {
      setRetryError(errorText(error));
    } finally {
      setRetrying(false);
    }
  };

  const unknownDate = enabled && years ? unknown.rows.filter((m) => !gone.includes(m.id)) : [];
  const { sel, overlays, dragProps } = useMaterialSelection({
    rows, resetKey: JSON.stringify([scope, layout, page.number]), variant: 'full',
    onOpen: (id) => choose(id, 2),
  });
  const selectable = rows.filter((m) => !sel.reasonOf(m.id)).length;
  const allState = sel.selected.size === 0 ? 'none' : sel.selected.size >= selectable ? 'all' : 'some';
  const folderName = (m: KbMaterialSummary) => m.folder_name || folders.find((f) => f.id === m.folder_id)?.name || '';

  return (
    <SelectionHeaderProvider>
    <section className="mt50w" data-view={layout === 'table' ? 'list' : 'shelf'} data-selection-surface="" data-pane="materials" aria-label="All materials" hidden={hidden}>
      <div className="pg"><div className="pg-in m50pg" {...sel.listProps}>
      <SelectionHeader className="pg-head" heading={<div>
        <h1 className="pg-title">{folders.find((f) => f.id === folderId)?.name || 'All materials'}</h1>
        <p className="pg-meta">{libraryCount || rows.length} materials
          {page.loaded && !page.hasNext && page.number === 1 && !years && !folderId && !search && status === 'all' && type === 'all'
            && ' · ' + rows.filter((row) => row.status === 'ready').length + ' ready'}
          {rows[0] && sort === 'newest' && addedLabel(rows[0].created_at) === 'today' && ' · updated today'}
        </p>
      </div>}>
        <span className="kb-head__spacer" />
        {(failedCount > 0 || libraryCount > PAGE_SIZE) && (
          <Button size="sm" icon="retry" busy={retrying} onClick={() => void retryFailed()}
            title={retryError ?? 'Add the materials that failed to the wiki again'}>
            {libraryCount > PAGE_SIZE ? 'Retry failed' : `Retry failed (${failedCount})`}
          </Button>
        )}
        {selectedRow && <IconButton icon="more" label="Material details" onClick={() => showDetails(true)} />}
        <IconButton icon="more" label="More filters and tools" aria-expanded={advanced} onClick={() => filtersOpen(!advanced)} />
      </SelectionHeader>
      <div>
        {processing && <section className="m50b" aria-label="SKAZ is reading">
          <h3 className="m50b__h">{processing.status === 'recording' ? 'Recording' : 'SKAZ is reading'}</h3>
          <button type="button" className="m50b__o" onClick={() => choose(processing.id, 2)}>
            <span className="m50b__k"><PaperIcon name={kindIcon[processing.kind]} /></span>
            <span className="t"><b>{processing.title}</b><small>{progress?.label || (processing.status === 'ready' ? 'Adding to wiki' : 'Reading')}</small></span>
            {percent !== null && <><span className="m50b__bar"><i style={{ width: percent + '%' }} /></span><span className="tnum m50b__p">{percent}%</span></>}
          </button>
        </section>}
        <div className="m50t">
          <div className="seg m50t__k" role="group" aria-label="Kind">
            {TYPE_OPTIONS.slice(0,6).map(o => <button key={o.value} aria-pressed={type === o.value} onClick={() => setType(o.value)}>{o.label}</button>)}
          </div>
          <span className="sp" />
          <Dropdown label="Sort" value={sort} onChange={v => setSort(v as Sort)} options={[
            { value: 'newest', label: 'Recently added' }, { value: 'oldest', label: 'Oldest first' }, { value: 'name', label: 'Title' },
          ]} />
          <div className="seg m50t__v" role="group" aria-label="View">
            {(['table','cards'] as const).map(v => <button key={v} aria-pressed={layout === v} aria-label={v === 'table' ? 'List' : 'Shelf'}
              onClick={() => prefs.getState().set({ materialView: v })}><PaperIcon name={v === 'table' ? 'list' : 'layout-grid'} /></button>)}
          </div>
        </div>
        {(advanced || years || type === 'documents' || type === 'images') && <div className="m50t">
          <Dropdown label="More types" options={[...TYPE_OPTIONS]} value={type} onChange={v => setType(v as TypeFilter)} />
          <DateFilter window={pubWindow} onChange={setPubWindow} />
          <OlderMaterials />
        </div>}
        <ExploreReminder active={!hidden} />
        {folderId === 'fld-explore' && <p className="kb-side__note kb-muted">Papers you add from Explore land here, apart from your folders.</p>}
        {page.loading && !page.loaded && <div className="kb-doc__wait"><Spinner label="Loading materials" /></div>}
        {enabled && page.error && (
          <Banner tone="error" title="Couldn’t load materials." actions={<Button size="sm" icon="retry" onClick={reload}>Try again</Button>}>{page.error}</Banner>
        )}
        {pubWindow && !enabled && dates.state?.load !== 'error' && <p role="status">Checking publication dates… {dates.state?.checked || ''}</p>}
        {pubWindow && dates.state?.load === 'error' && (
          <p className="kb-inline-error" role="alert">Couldn’t filter by publication date. {dates.state.error} <Button size="sm" onClick={dates.retry}>Try again</Button></p>
        )}
        {enabled && page.loaded && rows.length === 0 && (
          <EmptyState icon="materials" art={libraryCount || years ? undefined : <HalftoneArt id="materials" />} title={libraryCount || years ? 'Nothing matches these filters' : 'No materials yet'}
            action={libraryCount || years ? undefined : <Button size="sm" variant="fill" icon="plus" onClick={() => setAddOpen(true)}>Add material</Button>}>
            {pubWindow ? 'No publication in this window. Choose another window.' : libraryCount ? 'Choose another type or folder.' : 'Record, drop files or paste a link — everything lands here.'}
          </EmptyState>
        )}
        {rows.length > 0 && layout === 'table' && (
          <div id="mt-table" className="mt-table-wrap"><table className="tbl mt-table" {...sel.gridProps} aria-label="Materials">
            <thead><tr><th>Material <SelectAllBox state={allState} onChange={all => all ? sel.selectAll() : sel.clear()} /></th>
              <th>Size</th><th>Reading</th><th className="num">Wiki</th><th>Added</th></tr></thead>
            <tbody>
              {rows.map(m => (
                <tr key={m.id} className="row mt-row" {...sel.rowProps(m.id)} {...dragProps(m)} data-id={m.id}
                  aria-selected={sel.selected.has(m.id) || (selectedRow?.id ?? openedId) === m.id}
                  onClick={() => pick(m.id)} onDoubleClick={() => choose(m.id, 2)}>
                  <MaterialStats item={m} root={root} revision={revision}
                    check={<SelectionCheckbox checked={sel.selected.has(m.id)} reason={sel.reasonOf(m.id)} />}
                    status={m.wiki_state !== 'in_wiki' && m.wiki_state !== 'not_in_wiki' || m.status !== 'ready'
                      ? <WikiCell material={m} enginePause={enginePauses.get(m.id)} /> : null}
                    onOpen={() => choose(m.id, 2)} />
                  <td className="mt-added">{addedLabel(m.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        {overlays}
        {enabled && years && (unknownDate.length > 0 || unknown.number > 1 || unknown.error || counts.state.load === 'error') && (
          <section className="kb-amu" aria-label="Publication date unknown">
            <h2 className="kb-amu__head">Publication date unknown{counts.state.value && ` · ${counts.state.value.unknown}`}</h2>
            {counts.state.load === 'error' && <Button size="sm" onClick={counts.reload}>Retry count</Button>}
            {unknown.error && <p role="alert">{unknown.error} <Button size="sm" onClick={unknown.reload}>Try again</Button></p>}
            <ul>
              {unknownDate.map((m) => (
                <li key={m.id}>
                  <button type="button" className="kb-amt__open" onClick={() => choose(m.id, 2)}>{m.title}</button>
                </li>
              ))}
            </ul>
            <PageControls label="Unknown dates" page={unknown} />
          </section>
        )}
        {rows.length > 0 && layout === 'cards' && (
          <div className="m50-shelf"><ul className="m50s" aria-label="Materials" {...sel.gridProps}>
            {rows.map(m => {
              const read = readProgress(root, m.id);
              const words = m.title.split(':')[0] || m.title;
              const tones = { pdf:'a', book:'b', web:'c', audio:'d', video:'d', recording:'d', video_link:'d', image:'e', text:'e', docx:'e' };
              return <li className="m50s__it" key={m.id} {...sel.rowProps(m.id)} {...dragProps(m)}
                aria-selected={sel.selected.has(m.id) || selectedRow?.id === m.id}>
                <div role="gridcell">
                  <button type="button" className="m50s__b" aria-label={m.title} onClick={() => pick(m.id)}
                    onDoubleClick={() => choose(m.id, 2)}
                    onPointerMove={e => {
                      const c = e.currentTarget.querySelector<HTMLElement>('.m50c');
                      if (!c || reduced) { return; }
                      const r = e.currentTarget.getBoundingClientRect();
                      const x = (e.clientX-r.left)/r.width - 0.5, y = (e.clientY-r.top)/r.height - 0.5;
                      c.style.transform = `perspective(700px) rotateY(${(x*10).toFixed(2)}deg) rotateX(${(-y*8).toFixed(2)}deg) translateY(-3px)`;
                    }} onPointerLeave={e => { const c = e.currentTarget.querySelector<HTMLElement>('.m50c'); if (c) { c.style.transform = ''; } }}>
                    <span className="m50c" data-tone={tones[m.kind]} aria-hidden="true">
                      <span className="m50c__fx"><HalftoneArt id="materials" /></span>
                      <span className="m50c__k">{KIND_LABEL[m.kind]}</span>
                      <b className="m50c__t">{words.length > 64 ? words.slice(0,63)+'…' : words}</b>
                      <span className="m50c__a">{folderName(m)}</span>
                      {read !== null && <span className="m50c__r"><i style={{ width: read+'%' }} /></span>}
                    </span>
                  </button>
                  <span className="m50s__t">{m.title}</span>
                  <span className="m50s__m"><SelectionCheckbox checked={sel.selected.has(m.id)} reason={sel.reasonOf(m.id)} />{folderName(m)}</span>
                  {m.folder_id === 'fld-explore' && m.wiki_state === 'not_in_wiki' && m.status === 'ready' && <AddToWiki materialId={m.id} onAdded={reload} />}
                </div>
              </li>;
            })}
            <li className="m50s__it m50s__add"><button className="m50s__b" aria-label="Add material" onClick={() => setAddOpen(true)}>
              <span className="m50c m50c--add"><PaperIcon name="plus" /><b>Add</b><small>Drop files or paste a link</small></span>
            </button></li>
          </ul></div>
        )}
        {enabled && <PageControls label="Catalog" page={page} />}
      </div>
      </div>
      </div>
      {!hidden && details && selectedRow && <Modal open title="Material details" onClose={() => showDetails(false)}><MaterialDetails key={selectedRow?.id} selected={selectedRow} count={libraryCount}
        close={() => showDetails(false)} open={(id) => choose(id, 2)} /></Modal>}
    </section>
    </SelectionHeaderProvider>
  );
}

import { useEffect, useMemo, useState } from 'react';
import type { KbEnginePause, KbMaterialSummary } from '../../api/kb/types.gen';
import type { KbWikiState } from '../api/names';
import { Banner, Button, EmptyState, Icon, IconButton, Segmented, Spinner } from '../ui';
import { KIND_ICON, KIND_LABEL } from '../library/materialMeta';
import { useFolderTone } from '../document/parts';
import { errorText } from '../api/client';
import { useInterval, useLoad } from '../document/useLoad';
import { useLibrary, useServices, useUi } from '../state/context';
import { SelectAllBox, SelectionCheckbox, SelectionHeader, SelectionHeaderProvider } from '../ui/listSelection';
import { useMaterialSelection } from './materialBatch';
import { StippleStrip } from '../fx/stipple';
import { useSpotlight } from '../fx/spotlight';
import { HalftoneArt } from '../fx/halftone/HalftoneArt';
import { AddToWiki } from '../material/AddToWiki';
import { ExploreReminder } from './ExploreReminder';
import { OlderMaterials } from './OlderMaterials';
import { orderedFolders } from '../library/folderOrder';
import { DateFilter } from './DateFilter';
import { useDatedMaterials } from './publicationWindow';
import type { YearWindow } from './publicationWindow';
import { enginePauseText } from '../material/enginePause';

type TypeFilter = 'all' | 'recordings' | 'documents' | 'images' | 'links' | 'text';
type Sort = 'newest' | 'oldest' | 'name';
type Layout = 'table' | 'cards';

const KIND_FILTER: Record<KbMaterialSummary['kind'], Exclude<TypeFilter, 'all'>> = {
  recording: 'recordings',
  audio: 'recordings',
  video: 'recordings',
  video_link: 'recordings',
  pdf: 'documents',
  book: 'documents',
  docx: 'documents',
  image: 'images',
  web: 'links',
  text: 'text',
};

const TYPE_OPTIONS: ReadonlyArray<{ value: TypeFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'recordings', label: 'Recordings' },
  { value: 'documents', label: 'Documents' },
  { value: 'images', label: 'Images' },
  { value: 'links', label: 'Links' },
  { value: 'text', label: 'Text' },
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
  const { client } = useServices();
  const folders = useLibrary((s) => s.folders);
  const libraryCount = useLibrary((s) => s.materials.length);
  const revision = useLibrary((s) => s.revision);
  const showCenter = useUi((s) => s.showCenter);
  const openDocument = useUi((s) => s.openDocument);
  const openedId = useUi((s) => s.docMaterialId);
  const setAddOpen = useUi((s) => s.setAddMaterialOpen);
  const tone = useFolderTone();
  // SpotlightCard (stage 6): the cards layout's tiles are card surfaces; the table rows are not.
  const spotlight = useSpotlight();
  const [type, setType] = useState<TypeFilter>('all');
  const [folderId, setFolderId] = useState('');
  const [sort, setSort] = useState<Sort>('newest');
  const [layout, setLayout] = useState<Layout>('table');
  // N7-5: publication window ("Looking at 2024–2026"); materials with an unknown date are listed apart.
  const [pubWindow, setPubWindow] = useState<YearWindow | null>(null);
  const dated = useDatedMaterials(pubWindow);
  const { state, reload } = useLoad('all', async () => {
    const [materials, jobs] = await Promise.all([
      client.call('GET /kb/materials'), client.call('GET /kb/jobs').catch(() => []),
    ]);
    return { materials, jobs };
  });
  // The library list changed (added, recorded, deleted, renamed): read again, keeping the table on screen.
  useEffect(() => { reload(); }, [revision, reload]);
  const gone = useLibrary((s) => s.gone);
  const all = useMemo(() => (state.value?.materials ?? []).filter((m) => !gone.includes(m.id)), [state.value, gone]);
  const enginePauses = useMemo(() => new Map((state.value?.jobs ?? [])
    .flatMap((job) => job.material_id && job.engine_pause && (job.state === 'queued' || job.state === 'paused')
      ? [[job.material_id, job.engine_pause] as const] : [])), [state.value]);
  const busy = all.some((m) => m.status === 'processing' || m.status === 'recording'
    || m.wiki_state === 'processing' || m.wiki_state === 'queued')
    || [...enginePauses.values()].some((pause) => pause.retry_at !== null);
  useInterval(busy && !hidden, 3000, reload);
  const failedCount = all.filter((m) => m.wiki_state === 'failed' && m.status !== 'failed').length;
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

  const rows = useMemo(() => {
    const inside = dated.load === 'ready' ? dated.ids.inside : null;
    const out = all.filter((m) => (type === 'all' || KIND_FILTER[m.kind] === type) && (!folderId || m.folder_id === folderId)
      && (!inside || inside.has(m.id)));
    out.sort((a, b) => (sort === 'name' ? a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
      : sort === 'oldest' ? a.created_at.localeCompare(b.created_at) : b.created_at.localeCompare(a.created_at)));
    return out;
  }, [all, type, folderId, sort, dated]);
  const unknownDate = useMemo(() => (dated.load === 'ready'
    ? all.filter((m) => dated.ids.unknown.has(m.id) && (!folderId || m.folder_id === folderId)) : []), [all, dated, folderId]);
  const { sel, overlays, dragProps } = useMaterialSelection({
    rows, resetKey: `${type}|${folderId}|${layout}`, variant: 'full',
    onOpen: (id) => openDocument({ type: 'material', id }),
  });
  const selectable = rows.filter((m) => !sel.reasonOf(m.id)).length;
  const allState = sel.selected.size === 0 ? 'none' : sel.selected.size >= selectable ? 'all' : 'some';
  const folderName = (m: KbMaterialSummary) => m.folder_name || folders.find((f) => f.id === m.folder_id)?.name || '';

  return (
    <SelectionHeaderProvider>
    <section className="kb-center kb-allmat" data-selection-surface="" data-pane="materials" aria-label="All materials" hidden={hidden}>
      <SelectionHeader className="kb-head" heading={<h1 className="kb-head__title kb-allmat__title">All materials</h1>}>
        <span className="kb-muted kb-allmat__count">{all.length || libraryCount}</span>
        <span className="kb-head__spacer" />
        {failedCount > 0 && (
          <Button size="sm" icon="retry" busy={retrying} onClick={() => void retryFailed()}
            title={retryError ?? 'Add the materials that failed to the wiki again'}>
            Retry failed ({failedCount})
          </Button>
        )}
        <Button size="sm" variant="fill" icon="plus" onClick={() => setAddOpen(true)}>Add</Button>
        <IconButton icon="close" label="Close all materials" onClick={() => showCenter('chat')} />
      </SelectionHeader>
      <div className="kb-allmat__body" {...sel.listProps}>
        <div className="kb-amf">
          <Segmented label="Type" size="sm" value={type} options={TYPE_OPTIONS} onChange={setType} />
          <DateFilter window={pubWindow} onChange={setPubWindow} />
          {/* N3 moved here from Explore (EX3); in the filter row it wraps instead of crowding the header. */}
          <OlderMaterials />
          <span className="kb-head__spacer" />
          <label className="kb-select kb-select--sm">
            <span className="kb-visually-hidden">Folder</span>
            <select value={folderId} onChange={(e) => setFolderId(e.target.value)} aria-label="Folder">
              <option value="">Folder: all</option>
              {orderedFolders(folders).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
            <Icon name="chevronDown" size={12} className="kb-select__chev" />
          </label>
          <label className="kb-select kb-select--sm">
            <span className="kb-visually-hidden">Sort</span>
            <select value={sort} onChange={(e) => {
              const next = e.target.value;
              if (next === 'newest' || next === 'oldest' || next === 'name') { setSort(next); }
            }} aria-label="Sort">
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
              <option value="name">By name</option>
            </select>
            <Icon name="chevronDown" size={12} className="kb-select__chev" />
          </label>
          <Segmented label="View" size="sm" value={layout} onChange={setLayout} options={[
            { value: 'table', label: <Icon name="table" size={14} />, name: 'Table' },
            { value: 'cards', label: <Icon name="cards" size={14} />, name: 'Cards' },
          ]} />
        </div>
        <ExploreReminder active={!hidden} />
        {folderId === 'fld-explore' && <p className="kb-side__note kb-muted">Papers you add from Explore land here, apart from your folders.</p>}
        {state.load === 'loading' && !state.value && <div className="kb-doc__wait"><Spinner label="Loading materials" /></div>}
        {state.load === 'error' && (
          <Banner tone="error" title="Couldn’t load materials." actions={<Button size="sm" icon="retry" onClick={reload}>Try again</Button>}>{state.error}</Banner>
        )}
        {dated.load === 'error' && (
          <p className="kb-inline-error" role="alert">Couldn’t filter by publication date. {dated.error}</p>
        )}
        {state.value && rows.length === 0 && (
          <EmptyState icon="materials" art={all.length ? undefined : <HalftoneArt id="materials" />} title={all.length ? 'Nothing matches these filters' : 'No materials yet'}
            action={all.length ? undefined : <Button size="sm" variant="fill" icon="plus" onClick={() => setAddOpen(true)}>Add material</Button>}>
            {all.length ? (pubWindow ? 'No material was published in this window. Choose another one.' : 'Choose another type or folder.') : 'Record, drop files or paste a link — everything lands here.'}
          </EmptyState>
        )}
        {rows.length > 0 && layout === 'table' && (
          <table className="kb-amt" {...sel.gridProps} aria-label="Materials">
            <colgroup>
              <col className="kb-amt__c-sel" /><col className="kb-amt__c-type" /><col className="kb-amt__c-name" /><col className="kb-amt__c-folder" />
              <col className="kb-amt__c-added" /><col className="kb-amt__c-wiki" />
            </colgroup>
            <thead>
              <tr><th className="kb-amt__sel"><SelectAllBox state={allState} onChange={(all) => (all ? sel.selectAll() : sel.clear())} /></th><th aria-label="Type" /><th>Name</th><th className="kb-amt__folder-col">Folder</th><th className="kb-amt__added">Added</th><th>Wiki</th></tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.id} className={openedId === m.id ? 'is-current' : undefined} {...sel.rowProps(m.id)} {...dragProps(m)}
                  onClick={() => openDocument({ type: 'material', id: m.id })}>
                  {/* Own column, as in mockup lib-v1: the box never shares a cell with the type icon. */}
                  <td className="kb-amt__sel"><SelectionCheckbox checked={sel.selected.has(m.id)} reason={sel.reasonOf(m.id)} /></td>
                  <td className="kb-amt__type">
                    <Icon name={KIND_ICON[m.kind]} size={15} label={KIND_LABEL[m.kind]} />
                  </td>
                  <td className="kb-amt__name">
                    <button type="button" className="kb-amt__open" onClick={(e) => { e.stopPropagation(); openDocument({ type: 'material', id: m.id }); }}>
                      {m.title}
                    </button>
                  </td>
                  <td className="kb-amt__folder-col"><span className="kb-amt__folder"><span className="kb-fdot" style={{ background: tone(m.folder_id) ?? 'var(--kb-line)' }} aria-hidden="true" /><span className="kb-amt__cell">{folderName(m)}</span></span></td>
                  <td className="kb-amt__added kb-muted"><span className="kb-amt__cell">{addedLabel(m.created_at)}</span></td>
                  <td><WikiCell material={m} enginePause={enginePauses.get(m.id)} />{m.folder_id === 'fld-explore' && m.wiki_state === 'not_in_wiki' && m.status === 'ready' && <AddToWiki materialId={m.id} onAdded={reload} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {overlays}
        {unknownDate.length > 0 && (
          <section className="kb-amu" aria-label="Publication date unknown">
            <h2 className="kb-amu__head">Publication date unknown · {unknownDate.length}</h2>
            <ul>
              {unknownDate.map((m) => (
                <li key={m.id}>
                  <button type="button" className="kb-amt__open" onClick={() => openDocument({ type: 'material', id: m.id })}>{m.title}</button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {rows.length > 0 && layout === 'cards' && (
          <ul className="kb-amg" aria-label="Materials" {...sel.gridProps} {...spotlight}>
            {rows.map((m) => (
              <li key={m.id} {...sel.rowProps(m.id)} {...dragProps(m)}>
                <div role="gridcell">
                <button type="button" className={`kb-amc kb-spot${openedId === m.id ? ' is-current' : ''}`} onClick={() => openDocument({ type: 'material', id: m.id })}>
                  <span className="kb-amc__top"><SelectionCheckbox checked={sel.selected.has(m.id)} reason={sel.reasonOf(m.id)} /><Icon name={KIND_ICON[m.kind]} size={16} label={KIND_LABEL[m.kind]} /><span className="kb-head__spacer" /><WikiCell material={m} enginePause={enginePauses.get(m.id)} /></span>
                  <span className="kb-amc__title">{m.title}</span>
                  <span className="kb-amc__meta"><span className="kb-fdot" style={{ background: tone(m.folder_id) ?? 'var(--kb-line)' }} aria-hidden="true" />{folderName(m)}</span>
                  <span className="kb-amc__meta kb-muted">{addedLabel(m.created_at)}</span>
                </button>
                {m.folder_id === 'fld-explore' && m.wiki_state === 'not_in_wiki' && m.status === 'ready' && <AddToWiki materialId={m.id} onAdded={reload} />}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
    </SelectionHeaderProvider>
  );
}

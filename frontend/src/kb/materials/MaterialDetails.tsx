import type { KbMaterialSummary } from '../../api/kb/types.gen';
import { KIND_LABEL } from '../library/materialMeta';
import { ReadScans } from '../material/ReadScans';
import { useLoad } from '../document/useLoad';
import { useMaterialData, sizeOf } from '../material/MaterialView';
import { Button, IconButton, Spinner } from '../ui';
import { useState } from 'react';
import { errorText } from '../api/client';
import { useAskAbout } from '../document/parts';
import { FolderSelect } from '../library/folderDirectory';
import { requestWikiIngest } from '../material/AddToWiki';
import { FailedMaterial } from '../material/FailedMaterial';
import { DeleteDialog } from '../material/MaterialDialogs';
import { useRecognitionRecheck } from '../material/RecognitionRecheck';
import { StatusChips } from '../material/StatusChips';
import { useServices, useUi } from '../state/context';
import { NewDeck } from '../study/NewDeck';

export function MaterialCover({ material }: { material: KbMaterialSummary }) {
  const added = new Date(material.created_at);
  return <span className="kb-cover" data-kind={material.kind} aria-hidden="true">
    <span>{KIND_LABEL[material.kind]}</span>
    <b>{material.title.split(':')[0]}</b>
    <small>{[material.folder_name, Number.isFinite(added.getTime()) && 'Added ' + added.getFullYear()].filter(Boolean).join(' · ')}</small>
  </span>;
}

interface DetailProps {
  selected?: KbMaterialSummary;
  count: number;
  open: (id: string) => void;
  close: () => void;
}

export function MaterialDetails({ selected, count, open, close }: DetailProps) {
  if (!selected) {
    return <aside className="kb-catalog__details kb-catalog__empty" aria-label="Material details">
      <b>{count} {count === 1 ? 'material' : 'materials'}</b>
      <p>Click a material to see it here. Double-click opens it.</p>
    </aside>;
  }
  return <aside className="kb-catalog__details" aria-label="Material details">
    <IconButton label="Close details" icon="close" onClick={close} />
    <MaterialCover material={selected} />
    <h2>{selected.title}</h2>
    <DetailBody item={selected} open={open} />
  </aside>;
}

function DetailBody({ item, open }: { item: KbMaterialSummary; open: (id: string) => void }) {
  const { state, reload } = useMaterialData(item.id);
  const { client, bridge, library } = useServices();
  const ask = useAskAbout();
  const [dialog, setDialog] = useState<'cards' | 'remove' | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const material = state.value?.material;
  const jobs = state.value?.jobs ?? [];
  const card = material?.origin?.display_format === 'document' && (item.kind === 'pdf' || item.kind === 'book')
    && !/\.(pptx|key)$/i.test(material.origin.file_name ?? '');
  const display = useLoad(card ? item.id : null, () => client.call('GET /kb/materials/{material_id}/display',
    { path: { material_id: item.id }, query: { page: 1 } }));
  const recheck = useRecognitionRecheck(material ?? null, jobs, reload);
  const refresh = () => {
    reload();
    void library.getState().loadContent();
  };
  async function run(action: () => Promise<unknown>, refreshAfter = true) {
    if (busy) { return; }
    setError('');
    setBusy(true);
    try {
      await action();
      if (refreshAfter) { refresh(); }
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  const external = material?.origin?.url;
  const localMedia = item.kind === 'video' || item.kind === 'audio';
  const showFile = localMedia ? bridge.showMaterialFile && (() => bridge.showMaterialFile?.(item.id))
    : bridge.showInFinder && (() => bridge.showInFinder?.({ kind: 'material', id: item.id }));
  const openDocument = useUi((s) => s.openDocument);
  const source = material?.origin?.file_name || material?.origin?.url;
  const note = material?.wiki.note_page_id;
  const added = new Date(item.created_at);
  return <>
    <div className="kb-catalog__actions">
      <Button size="sm" variant="fill" onClick={() => open(item.id)}>Open</Button>
      <Button size="sm" variant="outline" onClick={() => ask({ type: 'material', id: item.id, title: item.title })}>Ask</Button>
      {material?.status === 'ready' && material.fragment_count > 0 && <Button size="sm" variant="outline"
        onClick={() => setDialog('cards')}>Make cards</Button>}
    </div>
    {state.load === 'error' && <p role="alert">{state.error} <Button size="sm" onClick={reload}>Try again</Button></p>}
    {state.load === 'loading' && !material && <Spinner label="Loading details" />}
    {material && <>
      {material.status === 'failed'
        ? <FailedMaterial material={material} onRetried={refresh} onDelete={() => setDialog('remove')} />
        : <StatusChips material={material} jobs={jobs} onAddToWiki={() => void run(() => requestWikiIngest(client, item.id))}
          adding={busy} onJobChanged={refresh} />}
      <dl>
        <dt>Kind</dt><dd>{[KIND_LABEL[material.kind], sizeOf(material)].filter(Boolean).join(' · ')}</dd>
        {source && <><dt>Source</dt><dd>{source}</dd></>}
        {Number.isFinite(added.getTime()) && <>
          <dt>Added</dt><dd>{added.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</dd>
        </>}
        <dt>Folder</dt>
        <dd><FolderSelect aria-label="Move to folder" value={material.folder_id} disabled={busy}
          onValue={(folder_id) => void run(() => client.call('PATCH /kb/materials/{material_id}',
            { path: { material_id: item.id }, body: { folder_id } }))} /></dd>
      </dl>
      {(note || material.wiki.concept_count > 0) && <>
        <h3>In the wiki</h3>
        {note && <Button size="sm" onClick={() => openDocument({ type: 'page', id: note })}>Source note</Button>}
        {material.wiki.concept_count > 0 && <p>{material.wiki.concept_count} {material.wiki.concept_count === 1 ? 'concept' : 'concepts'}</p>}
      </>}
      <div className="kb-catalog__actions">
        {external && /^https?:\/\//i.test(external) && <a className="kb-link" href={external} rel="noopener noreferrer"
          target="_blank">Open the original</a>}
        {material.origin?.type === 'file' && showFile && <Button size="sm" disabled={busy} onClick={() => void run(async () => {
          if (!await showFile()) { throw new Error('The original file could not be found.'); }
        }, false)}>Show in folder</Button>}
        {recheck.item && <Button size="sm" title={recheck.item.note} disabled={recheck.item.disabled}
          onClick={recheck.item.onSelect}>Check recognition again</Button>}
        {material.status !== 'failed' && material.status !== 'recording' && material.status !== 'processing'
          && <Button size="sm" variant="quiet" onClick={() => setDialog('remove')}>Remove</Button>}
      </div>
      {card && display.state.value && <ReadScans material={material} display={display.state.value} first={1}
        step={display.state.value.page_count ?? 1} jobs={jobs} reload={reload} />}
      {recheck.message}
      {error && <p role="alert">{error}</p>}
      {dialog === 'cards' && <NewDeck initial={[material]} onClose={() => setDialog(null)} />}
      {dialog === 'remove' && <DeleteDialog material={material} open onClose={() => setDialog(null)} />}
    </>}
  </>;
}

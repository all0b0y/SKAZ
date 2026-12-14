import type { KbMaterialSummary } from '../../api/kb/types.gen';
import { KIND_LABEL } from '../library/materialMeta';
import { useMaterialData, sizeOf } from '../material/MaterialView';
import { Button, IconButton, Spinner } from '../ui';
import { useUi } from '../state/context';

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
  const material = state.value?.material;
  const openDocument = useUi((s) => s.openDocument);
  const source = material?.origin?.file_name || material?.origin?.url;
  const note = material?.wiki.note_page_id;
  const added = new Date(item.created_at);
  return <>
    <div className="kb-catalog__actions">
      <Button size="sm" variant="fill" onClick={() => open(item.id)}>Open</Button>
    </div>
    {state.load === 'error' && <p role="alert">{state.error} <Button size="sm" onClick={reload}>Try again</Button></p>}
    {state.load === 'loading' && !material && <Spinner label="Loading details" />}
    {material && <>
      <dl>
        <dt>Kind</dt><dd>{[KIND_LABEL[material.kind], sizeOf(material)].filter(Boolean).join(' · ')}</dd>
        {source && <><dt>Source</dt><dd>{source}</dd></>}
        {Number.isFinite(added.getTime()) && <>
          <dt>Added</dt><dd>{added.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</dd>
        </>}
        <dt>Folder</dt><dd>{material.folder_name}</dd>
      </dl>
      {(note || material.wiki.concept_count > 0) && <>
        <h3>In the wiki</h3>
        {note && <Button size="sm" onClick={() => openDocument({ type: 'page', id: note })}>Source note</Button>}
        {material.wiki.concept_count > 0 && <p>{material.wiki.concept_count} {material.wiki.concept_count === 1 ? 'concept' : 'concepts'}</p>}
      </>}
    </>}
  </>;
}

import { PaperReader } from './PaperReader';
import { ReaderNote } from './ReaderNote';
import { useEffect, useMemo, useRef, useState } from 'react';
import { NewDeck } from '../study/NewDeck';
import { useMakeStudy } from '../study/makeFrom';
import { ShareButton } from '../ui/ShareButton';
import { MaterialContent } from './MaterialContent';
import { DocumentReader, SlideReader } from './DocumentReader';
import { ReaderTools } from './ReaderTools';
import { AnnotationContext, useAnnotations } from './Annotations';
import { MediaReader } from '../media/MediaReader';
import { MaterialSavedFrames } from './MaterialSavedFrames';
import type { KbCorrection, KbCorrectionChange, KbJob, KbMaterial } from '../../api/kb/types.gen';
import { errorText, KbApiError } from '../api/client';
import { Banner, Button, Icon, IconButton, Menu, Segmented, Spinner } from '../ui';
import { KIND_ICON, KIND_LABEL, formatTime } from '../library/materialMeta';
import { formatBytes } from '../materials/addItems';
import { useAskAbout } from '../document/parts';
import { ReaderPanelHeader } from '../document/readerSurface041/ReaderPanelHeader';
import { useReaderFocus } from '../document/readerSurface041/useReaderFocus';
import { useInterval, useLoad } from '../document/useLoad';
import { useScrollTarget } from '../document/useScrollTarget';
import { PassageView } from './PassageView';
import { useRecording, useServices, useUi, usePrefs } from '../state/context';
import type { DocTarget } from '../state/document';
import { ExcludedFragments, useMaterialGuard } from './ExcludedFragments';
import { UnreadableText } from './UnreadableText';
import { FailedMaterial } from './FailedMaterial';
import { isWithoutSpeech, NoSpeech } from './NoSpeech';
import { DeleteDialog, MoveDialog, RenameDialog } from './MaterialDialogs';
import type { MaterialDialog } from './MaterialDialogs';
import { requestWikiIngest } from './AddToWiki';
import { MoveTopicDialog } from './MoveTopicDialog';
import { CONTEXT_LIMIT, StatusChips } from './StatusChips';
import { HERMES_FALLBACK_POLICY_UNAVAILABLE } from '../api/hermesPolicy';
import { OverlapLine } from './OverlapLine';
import { changeNote, Transcript } from './Transcript';
import type { TranscriptView } from './Transcript';
import { useLiveMaterial } from '../recording/useLiveMaterial';
import { useRecognitionRecheck } from './RecognitionRecheck';
import { FreshnessNotice, useFreshness } from './FreshnessNotice';
import { ReadMarks } from './ReadMarks';
import { RepeatToggle, useMaterialRepeats, useRepeatView } from './RepeatMarks';

const MATERIAL_GONE = 'This material is no longer in the library — it was deleted.';

const SPEECH = new Set<KbMaterial['kind']>(['recording', 'audio', 'video', 'video_link']);
const NO_FRAGMENTS: KbMaterial['fragments'] = [];

interface MaterialData {
  material: KbMaterial;
  corrections: Array<KbCorrection>;
  jobs: Array<KbJob>;
}

const LANG = new Map(Object.entries({
  en: 'English', ru: 'Russian', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', pt: 'Portuguese',
  uk: 'Ukrainian', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', ar: 'Arabic', tr: 'Turkish', pl: 'Polish',
}));
export const languageName = (code: string) => LANG.get(code) ?? code.toUpperCase();

function durationOf(material: KbMaterial): number | null {
  const ends = material.fragments.map((f) => f.end_ms ?? f.start_ms).filter((v): v is number => v !== null);
  return ends.length ? Math.max(...ends) : null;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** How big the material is: duration of speech, pages of a PDF, dimensions/size of an image, words of a text. */
export function sizeOf(material: KbMaterial): string | null {
  if (SPEECH.has(material.kind)) {
    const d = durationOf(material);
    return d !== null ? formatTime(d) : null;
  }
  if (material.kind === 'pdf' || material.kind === 'book') {
    const pages = new Set(material.fragments.map((f) => f.page).filter((p) => p !== null));
    if (pages.size) {
      return count(pages.size, 'page', 'pages');
    }
  }
  if (material.kind === 'image') {
    if (material.origin?.width && material.origin?.height) {
      return `${material.origin.width} × ${material.origin.height}`;
    }
    return material.origin?.size_bytes ? formatBytes(material.origin.size_bytes) : null;
  }
  const words = material.fragments.reduce((n, f) => n + (f.text.match(/\S+/g)?.length ?? 0), 0);
  return words ? count(words, 'word', 'words') : null;
}

function ImageDetails({ material }: { material: KbMaterial }) {
  const o = material.origin;
  const specs = [
    o?.format ? o.format.toUpperCase() : o?.mime_type,
    o?.width && o?.height ? `${o.width} × ${o.height}` : null,
    o?.size_bytes ? formatBytes(o.size_bytes) : null,
  ].filter(Boolean).join(' · ');
  return (
    <div className="kb-excl" role="note" aria-label="Image details">
      <div className="kb-excl__toggle">
        <Icon name="image" size={14} />
        <span>{o?.file_name ?? material.title}</span>
      </div>
      {specs && <p className="kb-muted">{specs}</p>}
      <p className="kb-muted">{material.fragments.length ? 'Stored locally with text.' : 'Stored locally as an image without OCR or text extraction.'}</p>
    </div>
  );
}

/** One muted line under the title: type · date · size (and the translation, when there is one). */
function metaLine(material: KbMaterial): string {
  const parts: Array<string> = [KIND_LABEL[material.kind]];
  parts.push(new Date(material.created_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
  const size = sizeOf(material);
  if (size) {
    parts.push(size);
  }
  if (material.translation?.language) {
    const from = material.languages.map(languageName).join(', ');
    parts.push(from ? `${from} → ${languageName(material.translation.language)}` : `Translated to ${languageName(material.translation.language)}`);
  }
  return parts.join(' · ');
}

/** Material + its corrections and jobs; polled while anything about it is still running. */
export function useMaterialData(materialId: string) {
  const { client, library } = useServices();
  const loader = useLoad<MaterialData>(materialId, async () => {
    const material = await client.call('GET /kb/materials/{material_id}', { path: { material_id: materialId } }).catch((error: unknown) => {
      // Deleted elsewhere: drop the stale row from every list (the panel stays to say so).
      if (error instanceof KbApiError && error.status === 404) {
        void library.getState().forgetMaterial(materialId, { keepPanel: true });
        throw new KbApiError(404, MATERIAL_GONE);
      }
      throw error;
    });
    const [corrections, jobs] = await Promise.all([
      SPEECH.has(material.kind)
        ? client.call('GET /kb/materials/{material_id}/corrections', { path: { material_id: materialId } }).catch(() => [])
        : Promise.resolve([]),
      client.call('GET /kb/jobs', { query: { material_id: materialId } }).catch(() => []),
    ]);
    return { material, corrections, jobs };
  });
  const data = loader.state.value;
  // A material being recorded right now grows from the recording's live poll, not by re-reading it.
  const { material, followed } = useLiveMaterial(materialId, data?.material ?? null, loader.reload);
  const busy = data !== null && !followed && (data.material.status === 'processing' || data.material.status === 'recording'
    || data.material.wiki?.state === 'processing' || data.material.wiki?.state === 'queued'
    || data.jobs.some((j) => j.state === 'running' || j.state === 'queued'
      || (j.state === 'paused' && j.engine_pause?.retry_at)));
  // The next read starts 2 s after the previous one answered (the interval stops while one runs).
  useInterval(busy && loader.state.load !== 'loading', 2000, loader.reload);
  const state = useMemo(
    () => (data && material && material !== data.material ? { ...loader.state, value: { ...data, material } } : loader.state),
    [loader.state, data, material],
  );
  return { ...loader, state };
}

/**
 * A recording SKAZ made and that is paused or stopped may continue into the same material and
 * session (the old "Continue recording", also after a restart). The backend's carrier decides:
 * a recording without one (seeded, imported) never offers it.
 */
function useContinuable(material: KbMaterial | null): boolean {
  const { client } = useServices();
  const phase = useRecording((s) => s.phase);
  const id = material?.kind === 'recording' && material.status !== 'recording' && material.status !== 'processing' ? material.id : null;
  const [state, setState] = useState<{ id: string; ok: boolean } | null>(null);
  useEffect(() => {
    if (!id || phase !== 'idle') {
      return undefined;
    }
    let live = true;
    client.call('GET /kb/recordings/{material_id}', { path: { material_id: id } }).then(
      (view) => { if (live) { setState({ id, ok: view.recording_state === 'paused' || view.recording_state === 'stopped' }); } },
      () => { if (live) { setState({ id, ok: false }); } },
    );
    return () => { live = false; };
  }, [client, id, phase]);
  return id !== null && phase === 'idle' && state?.id === id && state.ok;
}

/** Material in the right panel (v10, decision 24). */
export function MaterialView({ target, nonce }: { target: DocTarget; nonce: number }) {
  const { client, library } = useServices();
  const openFullMaterial = useUi((s) => s.openFullMaterial);
  useEffect(() => {
    void client.call('POST /kb/materials/{material_id}/opened', { path: { material_id: target.id } })
      .then(() => library.getState().loadContent()).catch(() => undefined);
  }, [client, library, target.id]);

  return target.seg && !target.fullMaterial
    ? <PassageView key={`${target.id}:${target.seg}`} target={target} seg={target.seg} nonce={nonce} onOpenFull={openFullMaterial} />
    : <FullMaterialView key={target.id} target={target} nonce={nonce} />;
}

function FullMaterialView({ target, nonce }: { target: DocTarget; nonce: number }) {
  const { client, recording, ui } = useServices();
  const askAbout = useAskAbout();
  const make = useMakeStudy();
  const [cards, setCards] = useState(false);
  const readerView = usePrefs(s => s.readerView);
  const expanded = useUi((s) => s.docExpanded);
  const closeDoc = useUi((s) => s.closeDoc);
  const openDocument = useUi((s) => s.openDocument);
  const { state, reload, set } = useMaterialData(target.id);
  const data = state.value;
  const material = data?.material ?? null;
  const continuable = useContinuable(material);
  const guard = useMaterialGuard(target.id, material?.excluded_count ?? 0);
  const [chosenView, setView] = useState<TranscriptView | null>(null);
  const [dialog, setDialog] = useState<MaterialDialog>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const reader = material && !SPEECH.has(material.kind) && (material.fragments.length || material.origin?.display_format === 'document')
    && !/\.(pptx|key)$/i.test(material.origin?.file_name ?? '') ? material : null;
  const annotations = useAnnotations(reader, bodyRef);
  const hasTranslation = Boolean(material?.translation && material.translation.fragments.length > 0);
  const recheck = useRecognitionRecheck(material, data?.jobs ?? [], reload);
  // N3: passages the wiki already has. Text materials only; speech is shown as spoken.
  const repeatsData = useMaterialRepeats(target.id);
  const repeatMarks = useRepeatView(material && SPEECH.has(material.kind) ? null : repeatsData, material?.fragments ?? NO_FRAGMENTS, target.id);
  // N1 freshness: the blocks below the head and the manual entry point in the actions row (11/A).
  const freshness = useFreshness(material ? material.id : null, reload);

  const view = chosenView ?? (hasTranslation && !target.seg ? 'translation' : 'original');
  const targetKey = target.seg ? `seg-${target.seg}` : null;
  useScrollTarget(bodyRef, targetKey, nonce, data !== null);
  useReaderFocus(bodyRef, nonce, data !== null || state.load === 'error', targetKey);

  const onCorrection = (change: KbCorrectionChange) => {
    setNote(changeNote(change));
    reload();
  };
  const addToWiki = async (notesOnly = false) => {
    if (!material) {
      return;
    }
    setAdding(true);
    setAddError(null);
    try {
      await requestWikiIngest(client, material.id, notesOnly);
      reload();
    } catch (error) {
      setAddError(errorText(error));
    } finally {
      setAdding(false);
    }
  };
  const replace = (next: KbMaterial) => { if (data) { set({ ...data, material: next }); } };
  const viewOptions = [
    { value: 'original' as const, label: 'Original' },
    { value: 'translation' as const, label: 'Translation' },
    { value: 'both' as const, label: expanded ? 'Side by side' : 'Both', name: 'Both' },
  ];
  // 11/A: the notes action and the manual link check share one compact actions row; the freshness
  // block below appears only when it has something to say (marks, a result, a running check).
  const originUrl = material?.origin?.url ?? null;
  const jobsRunning = data?.jobs.some((j) => j.state === 'queued' || j.state === 'running') ?? false;
  const notesReady = material !== null && material.status === 'ready' && material.wiki?.state === 'in_wiki'
    && !material.wiki.note_page_id && !jobsRunning;
  // The entry point waits for the marks answer so it cannot appear and vanish when a "couldn't
  // check" result arrives (that result owns its own retry inside the freshness block).
  const checkable = originUrl !== null && freshness.asked && !freshness.couldNot;
  const notesPageId = material?.wiki?.state === 'in_wiki' ? material.wiki.note_page_id : null;

  const dialogs = material && (
        <>
          <RenameDialog material={material} open={dialog === 'rename'} onClose={() => setDialog(null)} onDone={replace} />
          <MoveDialog material={material} open={dialog === 'move'} onClose={() => setDialog(null)} onDone={replace} />
          {dialog === 'topic' && <MoveTopicDialog key={material.id} materialId={material.id} onClose={() => setDialog(null)} onDone={(topic) => setNote(`Moved to ${topic.path}.`)} />}
          <DeleteDialog material={material} open={dialog === 'delete'} onClose={() => setDialog(null)} />
        </>
      );
  const menu = <>
            <IconButton ref={moreRef} icon="more" label="Material actions" aria-haspopup="menu" aria-expanded={menuOpen}
              disabled={!material} onClick={() => setMenuOpen((v) => !v)} />
            <Menu open={menuOpen} onClose={() => setMenuOpen(false)} anchorRef={moreRef} label="Material actions" className="kb-reader-menu" items={[
              { id: 'move', label: 'Move to folder', icon: 'folder', onSelect: () => setDialog('move') },
              { id: 'topic', label: 'Topic ▸', icon: 'compass', onSelect: () => setDialog('topic') },
              { id: 'rename', label: 'Rename', icon: 'pencil', onSelect: () => setDialog('rename') },
              ...(material ? [
                { id: 'cards', label: 'Make cards from this', icon: 'deck' as const, onSelect: () => make('cards', [{ type: 'material', id: material.id, title: material.title }]) },
                { id: 'test', label: 'Make a test from this', icon: 'test' as const, onSelect: () => make('test', [{ type: 'material', id: material.id, title: material.title }]) },
              ] : []),
              ...(recheck.item ? [recheck.item] : []),
              {
                id: 'delete', label: 'Delete…', icon: 'trash', danger: true,
                disabled: material?.status === 'recording', note: material?.status === 'recording' ? 'Recording' : undefined,
                onSelect: () => setDialog('delete'),
              },
            ]} />
  </>;
  const metadata = material && data && <>
            <div className="kb-mat__head">
              <h2 className="kb-doc__title">{material.title}</h2>
              <p className="kb-doc__meta">{metaLine(material)}</p>
              <Button size="sm" onClick={() => setCards(true)}>Make cards</Button>
              {cards && <NewDeck initial={[material]} onClose={() => setCards(false)} />}
              <StatusChips material={material} jobs={data.jobs} onAddToWiki={() => void addToWiki()} adding={adding} onJobChanged={reload} />
              {(notesReady || checkable) && (
                <div className="kb-mat__actions">
                  {notesReady && (
                    <Button size="sm" variant="quiet" icon="pencil" disabled={adding} onClick={() => void addToWiki(true)}>
                      Write notes
                    </Button>
                  )}
                  {checkable && (
                    <Button size="sm" variant="quiet" busy={freshness.checking} disabled={freshness.checking}
                      onClick={() => void freshness.check()}>Check links</Button>
                  )}
                  {notesReady && material.wiki.error && material.wiki.error_code !== CONTEXT_LIMIT
                    && material.wiki.error_code !== HERMES_FALLBACK_POLICY_UNAVAILABLE
                    && <p className="kb-inline-error" role="alert">{material.wiki.error}</p>}
                </div>
              )}
              <OverlapLine overlap={material.overlap} />
              {repeatMarks.foldable && <RepeatToggle hide={repeatMarks.hide} onChange={repeatMarks.setHide} />}
              <ExcludedFragments materialId={material.id} count={material.excluded_count} guard={guard} onRestored={reload} />
            </div>
  </>;
  if (expanded && reader && material && data && material.status === 'ready' && material.fragments.length
      && material.kind !== 'image' && readerView !== 'original' && view === 'original') {
    return <div className="paper-reader" ref={bodyRef}>
      <PaperReader key={material.id + readerView} material={material} annotations={annotations} body={bodyRef}
        target={target.seg ?? null} info={<>{metadata}<FreshnessNotice freshness={freshness} onDelete={() => setDialog('delete')} />
          {addError && <p role="alert">{addError}</p>}{recheck.message}{note && <p role="status">{note}</p>}
          <UnreadableText pages={material.unreadable_pages ?? []} />
          <ReadMarks materialId={material.id} />
        </>}
        ask={() => askAbout({ type: 'material', id: material.id, title: material.title })}
        actions={<>
          <Button size="sm" onClick={() => ui.getState().toggleDocExpanded()}>Back to side panel</Button>
          {hasTranslation && <Segmented label="Show" size="sm" value={view} options={viewOptions} onChange={setView} />}
          {notesPageId && <Button size="sm" onClick={() => openDocument({type:'page', id:notesPageId})}>Notes</Button>}
          <ShareButton label="Share material" target={{ kind: 'material', id: material.id }} text={() => [material.title, ...material.fragments.map(f => f.text)].join('\\n\\n')} />
          {menu}
        </>}>
        <AnnotationContext.Provider value={annotations}>
          {readerView === 'paper' && material.origin?.display_format === 'document' ?
            <DocumentReader material={material} jobs={data.jobs} reload={reload} corrections={data.corrections}
              view="original" sideBySide target={{ seg: target.seg ?? null, quote: target.quote ?? null }}
              excluded={guard.excludedSegs} repeats={repeatMarks.view} onCorrectionChanged={onCorrection} /> :
            <Transcript paper={readerView} material={material} corrections={data.corrections} view="original" sideBySide
              target={{ seg: target.seg ?? null, quote: target.quote ?? null }}
              excluded={guard.excludedSegs} repeats={repeatMarks.view} onCorrectionChanged={onCorrection} />}
        </AnnotationContext.Provider>
      </PaperReader>
      {dialogs}
    </div>;
  }
  return (
    <>
      <ReaderPanelHeader
        typeLabel={material ? KIND_LABEL[material.kind] : 'Material'}
        typeIcon={material ? KIND_ICON[material.kind] : undefined}
        actions={(
          <>
            {material && material.fragments.length > 0 && <ReaderNote key={material.id} material={material} />}
            {reader && (
              <ReaderTools material={reader} body={bodyRef} annotations={annotations} />
            )}
            {notesPageId && (
              <Button size="sm" variant="quiet" aria-label="Open the notes" data-reader-action="notes"
                onClick={() => openDocument({ type: 'page', id: notesPageId }, {
                  destination: 'transcript', returnFocus: 'notes', origin: document.activeElement,
                  preserveCloseFocus: true,
                })}>Notes</Button>
            )}
            <IconButton icon="chats" label="Ask about material" disabled={!material || isWithoutSpeech(material)}
              onClick={() => material && askAbout({ type: 'material', id: material.id, title: material.title })} />
            <IconButton icon="folder" label="Move to folder" disabled={!material} onClick={() => setDialog('move')} />
            {material && <ShareButton label="Share material" target={{ kind: 'material', id: material.id }}
              text={() => [material.title, ...material.fragments.map((f) => f.text)].join('\n\n')} />}
          </>
        )}
        more={(
          <>
            {menu}
          </>
        )}
      />
      <div className="kb-doc__body" ref={bodyRef}>
        {state.load === 'loading' && !data && <div className="kb-doc__wait"><Spinner label="Opening the material" /></div>}
        {state.load === 'error' && !data && (
          <Banner tone="error" title="Couldn’t open this material."
            actions={state.error === MATERIAL_GONE
              ? <Button size="sm" icon="close" onClick={closeDoc}>Close</Button>
              : <Button size="sm" icon="retry" onClick={reload}>Try again</Button>}>{state.error}</Banner>
        )}
        {material && data && (
          <article className={`kb-doc__article kb-mat${expanded ? ' is-wide' : ''}`} data-material-kind={material.kind}>
            {metadata}
            <FreshnessNotice freshness={freshness} onDelete={() => setDialog('delete')} />
            {continuable && (
              <div className="kb-mat__actions">
                <Button size="sm" variant="outline" icon="mic" onClick={() => void recording.getState().continueRecording(material.id)}>
                  Continue recording
                </Button>
              </div>
            )}
            {addError && <p className="kb-inline-error" role="alert">{addError}</p>}
            {recheck.message}
            {note && <p className="kb-mat__note" role="status">{note}</p>}
            <UnreadableText pages={material.unreadable_pages ?? []} />
            {material.status === 'failed' && (
              <FailedMaterial material={material} onDelete={() => setDialog('delete')} onRetried={reload} />
            )}
            {hasTranslation && (
              <Segmented label="Show" size="sm" value={view} options={viewOptions} onChange={setView} />
            )}
            {material.kind === 'video_link' && <MaterialSavedFrames materialId={material.id} title={material.title} />}
            {['audio', 'video', 'video_link'].includes(material.kind) && material.status === 'ready' ? (
              <><MediaReader key={material.id} material={material} corrections={data.corrections}
                view={hasTranslation ? view : 'original'} sideBySide={expanded}
                target={{ seg: target.seg ?? null, quote: target.quote ?? null }}
                excluded={guard.excludedSegs} onCorrectionChanged={onCorrection} />
                {isWithoutSpeech(material) && <NoSpeech material={material} onDelete={() => setDialog('delete')} />}</>
            ) : isWithoutSpeech(material) ? (
              <NoSpeech material={material} onDelete={() => setDialog('delete')} />
            ) : material.kind === 'image' && view === 'original' ? (
              material.status === 'failed' ? null
                : material.status === 'ready' ? <><MaterialContent key={material.id} id={material.id} title={material.title} /><ImageDetails material={material} /></>
                : <p className="kb-muted">This image is being prepared.</p>
            ) : material.origin?.display_format === 'document' && view === 'original' ? (
              /\.(pptx|key)$/i.test(material.origin.file_name ?? '') ?
                <SlideReader material={material} corrections={data.corrections} view="original" sideBySide={expanded}
                  target={{ seg: target.seg ?? null, quote: target.quote ?? null }} excluded={guard.excludedSegs}
                  nonce={nonce} onCorrectionChanged={onCorrection} /> :
                <AnnotationContext.Provider value={annotations}>
                  <DocumentReader material={material} jobs={data.jobs} reload={reload} corrections={data.corrections} view="original" sideBySide={expanded}
                    target={{ seg: target.seg ?? null, quote: target.quote ?? null }} excluded={guard.excludedSegs}
                    repeats={repeatMarks.view} onCorrectionChanged={onCorrection} />
                </AnnotationContext.Provider>
            ) : material.fragments.length === 0 ? (
              material.status === 'failed' ? null
                : <p className="kb-muted">{material.status === 'ready' ? 'This material has no text.' : 'The text appears here as soon as it is ready.'}</p>
            ) : (
              <AnnotationContext.Provider value={reader ? annotations : null}>
              <Transcript material={material} corrections={data.corrections} view={hasTranslation ? view : 'original'}
                sideBySide={expanded} target={{ seg: target.seg ?? null, quote: target.quote ?? null }}
                excluded={guard.excludedSegs} repeats={repeatMarks.view} onCorrectionChanged={onCorrection} />
              </AnnotationContext.Provider>
            )}
            {material.kind === 'web' && material.origin?.url && (
              <p className="kb-arturl">
                <Icon name="link" size={14} />
                <span className="kb-arturl__t">{material.origin.url}</span>
                <a className="kb-link" href={material.origin.url} rel="noreferrer noopener"
                  onClick={(e) => { e.preventDefault();
                    const url = material.origin?.url;
                    if (url) { window.open(url, '_blank', 'noopener'); } }}>
                  Original ↗
                </a>
              </p>
            )}
            {material.status === 'ready' && material.fragments.length > 0 && <ReadMarks materialId={material.id} />}
          </article>
        )}
      </div>
      {dialogs}
    </>
  );
}

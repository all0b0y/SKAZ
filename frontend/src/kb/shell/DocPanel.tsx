import { useState } from 'react';
import type { RightView } from '../state/document';
import { PageView } from '../wiki/PageView';
import { MaterialView } from '../material/MaterialView';
import { PassageView } from '../material/PassageView';
import { useLibrary, useServices } from '../state/context';
import { Button, Spinner } from '../ui';
import { ReaderPanelHeader } from '../document/readerSurface041/ReaderPanelHeader';
import { GraphPanel } from '../graph/GraphPanel';
import { LivePanel } from '../recording/LivePanel';
import { WikiFileView } from '../wiki/WikiFileView';
import { PermissionReview } from '../chat/PermissionReview';
import { StudyPanel } from '../study/StudyBlock';
import { ChatOverview } from '../overview/ChatOverview';

const LABEL: Record<RightView['kind'], string> = {
  doc: 'Document',
  graph: 'Graph of connections',
  live: 'Live recording',
  wikifile: 'Document',
  review: 'Review',
  study: 'Flashcards and tests',
  overview: 'Chat overview',
};

function CitationLibrary({ id }: { id: string }) {
  const { bridge, library } = useServices();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choose = async () => {
    setBusy(true);
    setError(null);
    try {
      const path = await bridge.chooseStorageRoot?.();
      if (!path) { return; }
      const result = await library.getState().connect(path, id);
      if (!result.ok) { setError(result.error); }
    } catch { setError('Could not open the folder chooser. Try again.'); }
    finally { setBusy(false); }
  };
  return <><ReaderPanelHeader typeLabel="Source passage" /><div className="kb-doc__article">
    <p role="status">Open the library that contains this citation.</p>
    {bridge.chooseStorageRoot && <Button busy={busy} onClick={() => void choose()}>Choose existing library…</Button>}
    {error && <p role="alert">{error}</p>}
  </div></>;
}

/**
 * Right panel: exists only while something is open (decision 13). It shows a wiki page or a
 * material (`openDocument`), the graph (wide), or the live transcript of a recording.
 * ⤢ gives it the centre instead of the chat, ✕ closes it. Each view brings its own header.
 */
export function DocPanel({ view, expanded, width }: { view: RightView; expanded: boolean; width: number }) {
  const library = useLibrary((s) => s.library);
  const source = view.kind === 'doc' ? view.target : null;
  const checkingLibrary = !!source?.libraryId && library === null;
  const wrongLibrary = !!source?.libraryId && (library?.state !== 'ready' || library.library_id !== source.libraryId);
  return (
    <aside
      id="kb-doc"
      className={`kb-doc kb-doc--${view.kind}${expanded ? ' is-expanded' : ''}`}
      data-pane="doc"
      data-state={expanded ? 'expanded' : 'open'}
      data-view={view.kind === 'doc' ? view.target.type : view.kind}
      aria-label={LABEL[view.kind]}
      tabIndex={view.kind === 'doc' || view.kind === 'wikifile' ? -1 : undefined}
      style={expanded ? undefined : { width }}
    >
      {checkingLibrary && <Spinner label="Checking the citation’s library" />}
      {wrongLibrary && !checkingLibrary && source?.libraryId && <CitationLibrary key={source.libraryId} id={source.libraryId} />}
      {!wrongLibrary && view.kind === 'doc' && view.target.type === 'page' && <PageView key={view.target.id} target={view.target} nonce={view.nonce} />}
      {!wrongLibrary && view.kind === 'doc' && view.target.type === 'material' && (view.target.seg
        ? <PassageView key={view.nonce} target={view.target} seg={view.target.seg} nonce={view.nonce} />
        : <MaterialView key={view.target.id} target={view.target} nonce={view.nonce} />)}
      {view.kind === 'graph' && <GraphPanel />}
      {view.kind === 'live' && <LivePanel materialId={view.materialId} />}
      {view.kind === 'wikifile' && <WikiFileView key={view.name} name={view.name} nonce={view.nonce} />}
      {view.kind === 'review' && <PermissionReview key={view.partId} chatId={view.chatId} partId={view.partId} />}
      {view.kind === 'study' && <StudyPanel key={view.studyId} chatId={view.chatId} studyId={view.studyId} />}
      {view.kind === 'overview' && <ChatOverview key={view.chatId} chatId={view.chatId} />}
    </aside>
  );
}

import { useUi } from '../state/context';
import type { RightView } from '../state/document';
import { SourcesFrontPage } from '../cite/SourcesFrontPage';
import { PassageView } from '../material/PassageView';
import { PageView } from '../wiki/PageView';
import { MaterialView } from '../material/MaterialView';
import { GraphPanel } from '../graph/GraphPanel';
import { LivePanel } from '../recording/LivePanel';
import { WikiFileView } from '../wiki/WikiFileView';
import { PermissionReview } from '../chat/PermissionReview';
import { StudyPanel } from '../study/StudyBlock';
import { ChatOverview } from '../overview/ChatOverview';

const LABEL: Record<RightView['kind'], string> = {
  doc: 'Document',
  sources: 'Document',
  graph: 'Graph of connections',
  live: 'Live recording',
  wikifile: 'Document',
  review: 'Review',
  study: 'Flashcards and tests',
  overview: 'Chat overview',
};

/**
 * Right panel: exists only while something is open (decision 13). It shows a wiki page or a
 * material (`openDocument`), the graph (wide), or the live transcript of a recording.
 * ⤢ gives it the centre instead of the chat, ✕ closes it. Each view brings its own header.
 */
export function DocPanel({ view, expanded, width }: { view: RightView; expanded: boolean; width: number }) {
  const close = useUi(s => s.closeDoc);
  return (
    <aside
      id="kb-doc"
      className={`kb-doc kb-doc--${view.kind}${expanded ? ' is-expanded' : ''}`}
      data-pane="doc"
      data-state={expanded ? 'expanded' : 'open'}
      data-view={view.kind === 'doc' ? view.target.type : view.kind}
      aria-label={LABEL[view.kind]}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.defaultPrevented && event.nativeEvent.composedPath().includes(event.currentTarget)
          && (view.kind === 'sources' || (view.kind === 'doc' && view.closeFocus))) {
          event.preventDefault();
          close();
        }
      }}
      tabIndex={view.kind === 'doc' || view.kind === 'sources' || view.kind === 'wikifile' ? -1 : undefined}
      style={expanded ? undefined : { width }}
    >
      {view.kind === 'doc' && view.target.type === 'page' && <PageView key={view.target.id} target={view.target} nonce={view.nonce} />}
      {view.kind === 'doc' && view.target.type === 'material' && (view.target.seg && !view.fullMaterial
        ? <PassageView key={view.target.id + ':' + view.target.seg} id={view.target.id} seg={view.target.seg} quote={view.target.quote} nonce={view.nonce} />
        : <MaterialView key={view.target.id} target={view.target} nonce={view.nonce} />)}
      {view.kind === 'sources' && <SourcesFrontPage view={view} />}
      {view.kind === 'graph' && <GraphPanel />}
      {view.kind === 'live' && <LivePanel materialId={view.materialId} />}
      {view.kind === 'wikifile' && <WikiFileView key={view.name} name={view.name} nonce={view.nonce} />}
      {view.kind === 'review' && <PermissionReview key={view.partId} chatId={view.chatId} partId={view.partId} />}
      {view.kind === 'study' && <StudyPanel key={view.studyId} chatId={view.chatId} studyId={view.studyId} />}
      {view.kind === 'overview' && <ChatOverview key={view.chatId} chatId={view.chatId} />}
    </aside>
  );
}

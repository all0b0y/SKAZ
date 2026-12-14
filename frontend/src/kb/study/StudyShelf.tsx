import { useState } from 'react';
import type { KbStudyShelfEntry } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { PAGE_KIND_ICON } from '../document/parts';
import { useLoad } from '../document/useLoad';
import { useLibrary, useServices, useUi } from '../state/context';
import { Button, EmptyState, Icon } from '../ui';
import { NewDeck } from './NewDeck';
import { studyApi } from './api';
import { PageControls, useCursorPage } from '../ui/cursorPage';

const EMPTY_HINT = {
  deck: 'Ask an agent for flashcards from your materials, then “Save to Study” in the block.',
  test: 'Ask an agent for a test from your materials, then “Save to Study” in the block.',
};

type ShelfChange = Awaited<ReturnType<typeof studyApi.archive | typeof studyApi.keep>>;
type Act = (work: () => Promise<ShelfChange>) => Promise<void>;

function ShelfRow({ entry, act }: { entry: KbStudyShelfEntry; act: Act }) {
  const { client } = useServices();
  const openDocument = useUi((s) => s.openDocument);
  const current = useUi((s) => s.right?.kind === 'doc' && s.right.target.type === 'page' && s.right.target.id === entry.page_id);
  return (
    <li>
      <button type="button" className={`kb-row${current ? ' is-current' : ''}`} aria-current={current ? 'true' : undefined}
        onClick={() => openDocument({ type: 'page', id: entry.page_id })}>
        <Icon name={PAGE_KIND_ICON[entry.kind]} size={16} className="kb-row__icon" />
        <span className="kb-row__text">{entry.title}</span>
      </button>
      {entry.suggest_archive && (
        <div className="kb-shelf__hint">
          <span className="kb-shelf__badge">Archive suggested</span>
          <p>All learned and not opened for a long time. Archive it? SKAZ won’t do it by itself.</p>
          <div className="kb-shelf__actions">
            <Button size="sm" onClick={() => void act(() => studyApi.archive(client, entry.page_id))}>Archive</Button>
            <Button size="sm" variant="quiet" onClick={() => void act(() => studyApi.keep(client, entry.page_id))}>Not now</Button>
          </div>
        </div>
      )}
    </li>
  );
}

function Fold({ id, label, count, open, onToggle, children }: {
  id: string; label: string; count: number; open: boolean; onToggle: () => void; children: React.ReactNode;
}) {
  const bodyId = `kb-study-body-${id}`;
  return (
    <div className="kb-wfold" data-kind={id}>
      <h3 className="kb-wfold__head">
        <button type="button" className="kb-row kb-wfold__toggle" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
          <span className="kb-row__text kb-wfold__label">{label}</span>
          <span className="kb-row__count">{count}</span>
        </button>
      </h3>
      <div className={`kb-fold${open ? ' is-open' : ''}`} id={bodyId} data-open={open ? 'true' : 'false'}>
        <div className="kb-fold__in" {...(open ? {} : { inert: '' })}>{children}</div>
      </div>
    </div>
  );
}

/**
 * Study section in the side panel (N4-7, N4-8, F6): saved decks, tests, and what is archived,
 * kept apart from the wiki's concept/note/analysis/folder pages. An archived test's questions and
 * mistakes stay with the agent; here it is only hidden.
 */
export function useShelfSection(kind: 'decks' | 'tests' | 'archived', root: string, revision: string, open: boolean) {
  const { client } = useServices();
  return useCursorPage(JSON.stringify([root, kind]), revision, open,
    (cursor, limit) => client.call('GET /kb/study-library/section', { query: { section: kind, limit, ...cursor } }),
    (row) => ({ after_key: row.title, after_id: row.page_id }));
}

export function StudyShelf({ wikiEmpty = false }: { wikiEmpty?: boolean } = {}) {
  const { client, ui } = useServices();
  const root = useLibrary((s) => s.library?.root) ?? '';
  const overview = useUi(s => s.center === 'study' && !s.docExpanded);
  const [creating, setCreating] = useState(false);
  const [decksOpen, setDecksOpen] = useState(true);
  const [testsOpen, setTestsOpen] = useState(true);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const revision = useLibrary((s) => s.revision);
  const [version, invalidate] = useState(0);
  const stamp = `${revision}:${version}`;
  const { state, reload } = useLoad(JSON.stringify([root, stamp]), () => client.call('GET /kb/study-library/counts'));
  const decks = useShelfSection('decks', root, stamp, decksOpen);
  const tests = useShelfSection('tests', root, stamp, testsOpen);
  const archived = useShelfSection('archived', root, stamp, archivedOpen);
  const act: Act = async (work) => {
    setError(null);
    try { await work(); invalidate((v) => v + 1); } catch (error_) { setError(errorText(error_)); }
  };
  const shelf = state.value;
  const list = (entries: Array<KbStudyShelfEntry>, kind: 'deck' | 'test', label: string) => (entries.length === 0
    ? !wikiEmpty && <EmptyState icon={PAGE_KIND_ICON[kind]} title={`No ${label} yet`} compact>{EMPTY_HINT[kind]}</EmptyState>
    : <ul className="kb-list" aria-label={label}>{entries.map((e) => <ShelfRow key={e.page_id} entry={e} act={act} />)}</ul>);
  return (
    <div className="kb-side__scroll">
      <button type="button" className={overview ? 'kb-row is-current' : 'kb-row'} aria-current={overview ? 'page' : undefined} onClick={() => {
        const view = ui.getState();
        view.showCenter('study');
        if (view.docExpanded) { view.toggleDocExpanded(); }
      }}>Overview</button>
      {!overview && <Button size="sm" icon="plus" onClick={() => setCreating(true)}>New deck</Button>}
      {creating && <NewDeck onClose={() => setCreating(false)} />}
      <Fold id="deck" label="Decks" count={shelf?.decks ?? 0} open={decksOpen} onToggle={() => setDecksOpen(!decksOpen)}>
        {decksOpen && decks.loaded && list(decks.rows, 'deck', 'decks')}
        <PageControls label="Decks" page={decks} />
      </Fold>
      <Fold id="test" label="Tests" count={shelf?.tests ?? 0} open={testsOpen} onToggle={() => setTestsOpen(!testsOpen)}>
        {testsOpen && tests.loaded && list(tests.rows, 'test', 'tests')}
        <PageControls label="Tests" page={tests} />
      </Fold>
      {(shelf?.archived ?? 0) > 0 && (
        <Fold id="archived" label="Archived" count={shelf?.archived ?? 0} open={archivedOpen} onToggle={() => setArchivedOpen(!archivedOpen)}>
          <ul className="kb-list" aria-label="archived">
            {archivedOpen && archived.rows.map((entry) => (
              <li key={entry.page_id} className="kb-shelf__archived">
                <div className="kb-shelf__archived-text">
                  <span className="kb-row__text">{entry.title}</span>
                  <span className="kb-shelf__meta">
                    {entry.archived_by === 'auto' ? 'Auto-archived after 60 days' : 'Archived by you'}
                  </span>
                </div>
                <Button size="sm" variant="quiet" aria-label={`Bring back ${entry.title}`}
                  onClick={() => void act(() => studyApi.unarchive(client, entry.page_id))}>Bring back</Button>
              </li>
            ))}
          </ul>
          <PageControls label="Archived" page={archived} />
          <p className="kb-side__note">Questions and mistakes stay with the agent; here they are only hidden.</p>
        </Fold>
      )}
      <p className="kb-side__note">Concepts and terms stay in the wiki — only flashcards and tests live here.</p>
      {error && <p className="kb-inline-error" role="alert">{error}</p>}
      {state.load === 'error' && <p role="alert">{state.error} <Button size="sm" onClick={reload}>Try again</Button></p>}
      {[decks, tests, archived].map((page, i) => page.error && <p key={i} role="alert">{page.error} <Button size="sm" onClick={page.reload}>Try again</Button></p>)}
    </div>
  );
}

/** The manual delete's line (N4-8): says what goes along; holds even when its details can't be read. */
export function StudyDeleteWarning({ pageId }: { pageId: string }) {
  const { client } = useServices();
  const { state } = useLoad(`study-delete-${pageId}`, () => studyApi.deleteWarning(client, pageId));
  return <p className="kb-shelf__warning" role="note">{state.value?.text ?? 'Its mistake history goes too. This can’t be undone.'}</p>;
}

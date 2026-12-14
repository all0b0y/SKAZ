import { usePrefs } from '../state/context';
import { PaperIcon } from '../paper/Icon';
import { pageIcon } from './WikiSide';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { DeckPage, TestPage } from '../study/DeckPage';
import { NewDeck } from '../study/NewDeck';
import { useMakeStudy } from '../study/makeFrom';
import { ShareButton } from '../ui/ShareButton';
import type { KbBlock, KbJob, KbPage } from '../../api/kb/types.gen';
import { errorText, KbApiError } from '../api/client';
import { MarkdownView } from '../ui/markdown/Markdown';
import type { InAppLink } from '../ui/AnswerMarkdown';
import { Banner, Button, EmptyState, Icon, IconButton, Menu, Modal, Spinner } from '../ui';
import { useServices, useUi } from '../state/context';
import type { DocTarget } from '../state/document';
import {
  FolderTag, PAGE_KIND_ICON, PAGE_KIND_LABEL, PageChip, useAskAbout, useFolderTone,
} from '../document/parts';
import { blockMarkdown, inAppTarget, plural, readableBlockText, relativeTime } from '../document/text';
import { useInterval, useLoad } from '../document/useLoad';
import { ReaderPanelHeader } from '../document/readerSurface041/ReaderPanelHeader';
import { useNotesTranscript } from '../document/readerSurface041/useNotesTranscript';
import { useReaderFocus } from '../document/readerSurface041/useReaderFocus';
import { useScrollTarget } from '../document/useScrollTarget';
import {
  canEdit, CLAIM_ICON, CLAIM_LABEL, groupSections, isEditedByUser, isNavigation, isSkazConnection, namesItsKind,
} from './blocks';
import { quoteAttrs } from '../ui/Selection';
import type { QuoteSource } from '../ui/Selection';
import { SourceMarks, SourcesProvider, SourcesRow } from '../cite/SourceMarks';
import { indexSources } from '../cite/sources';
import { OutdatedFootnote, PageFreshnessProvider } from '../material/OutdatedFootnote';
import { useOpenInObsidian } from '../document/fileActions';
import { DeletePageDialog, RenamePageDialog } from './PageDialogs';
import { PageCorrection, usePageCorrections } from './PageCorrection';
import type { Proposal } from './PageCorrection';
import { PageHistory } from './PageHistory';
import type { PageDialog } from './PageDialogs';
import { DiagramPreviews } from '../ui/markdown/Diagram';
import { WikiTermsButton } from './WikiTermsButton';
import { ClaimLabel } from './ClaimLabel';
import { Catalogue, KIND_LABEL, PageClaims } from './WikiCatalogue';
import { useMotionLevel } from '../ui/motionLevel';
import { usePixelSwap } from '../fx/pixel/usePixelSwap';
import { PixelCover } from '../fx/pixel/PixelCover';

const PAGE_GONE = 'Page was removed from the wiki.';

/**
 * Block text rendered by the old UI's safe Markdown renderer (no raw HTML, http(s) links only);
 * its wikilinks to pages and materials open them here (QA C1/C2).
 */
function BlockMarkdown({ block, quote }: { block: KbBlock; quote: QuoteSource }) {
  const openDocument = useUi((s) => s.openDocument);
  const inAppLink = useCallback<InAppLink>((href, label, key) => {
    const target = inAppTarget(href);
    if (!target) {
      return null;
    }
    return (
      <button key={key} type="button" className="kb-wikilink" data-link={target.type}
        onClick={() => openDocument(target)}>{label}</button>
    );
  }, [openDocument]);
  // Quotable: a selection here becomes a quote token of this block (ui/Selection.tsx).
  return (
    <div className="kb-md" {...quoteAttrs(quote)}>
      <MarkdownView className="md" pieces={[blockMarkdown(block.text, block.links, block.owner !== 'user')]} inAppLink={inAppLink} theadClassName="md__thead" />
    </div>
  );
}

export { ClaimLabel };

/** A re-check that ended without a result: the job's own reason, and whether Settings fixes it. */
export interface RecheckFailure {
  message: string;
  agentUnavailable: boolean;
}

/** `KbJob.error_code`: the agent can't work until it is fixed in Settings → Accounts & keys. */
const AGENT_UNAVAILABLE = 'AGENT_UNAVAILABLE';

/** Why a finished re-check job did not change the block, in the words the user reads. */
export function recheckFailure(job: KbJob): RecheckFailure | null {
  if (job.state === 'done' || job.state === 'running') {
    return null;
  }
  const fallback = job.state === 'failed' ? 'The re-check failed.' : 'The re-check was stopped before it finished.';
  return { message: job.error?.trim() || fallback, agentUnavailable: job.error_code === AGENT_UNAVAILABLE };
}

interface BlockActions {
  reload: () => void;
  edit: (block: KbBlock, text: string) => Promise<string | null>;
  recheck: (block: KbBlock) => Promise<string | null>;
  remove: (block: KbBlock) => Promise<string | null>;
  rechecking: (blockId: string) => boolean;
  failure: (blockId: string) => RecheckFailure | null;
  dismissFailure: (blockId: string) => void;
}

function RecheckFailed({ failure, onRetry, onDismiss }: { failure: RecheckFailure; onRetry: () => void; onDismiss: () => void }) {
  const openSettings = useUi((s) => s.openSettings);
  return (
    <div className="kb-block__failed" role="alert">
      <p className="kb-inline-error"><b>Couldn’t re-check against sources.</b> {failure.message}</p>
      <div className="kb-block__failed-actions">
        {/* The agent can't work (none connected, signed out, outdated): the fix is in Settings, a
            retry alone would fail the same way, so it comes first. */}
        {failure.agentUnavailable && (
          <Button size="sm" variant="outline" icon="settings" onClick={() => openSettings('conn')}>Open Accounts &amp; keys</Button>
        )}
        <Button size="sm" variant="quiet" icon="retry" onClick={onRetry}>Try again</Button>
        <Button size="sm" variant="quiet" onClick={onDismiss}>Dismiss</Button>
      </div>
    </div>
  );
}

function BlockEditor({ initial, agentBlock, onSave, onCancel, onRecheck, noteLabel }: {
  noteLabel?: string;
  initial: string;
  agentBlock: boolean;
  onSave: (text: string) => Promise<string | null>;
  onCancel: () => void;
  onRecheck?: () => void;
}) {
  const inputId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!noteLabel || !input.current) { return; }
    input.current.setSelectionRange(initial.length, initial.length);
    input.current.scrollIntoView?.({ block: 'center' });
  }, [initial, noteLabel]);
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (busy) { return; }
    if (!text.trim()) { setError('Write something or cancel.'); return; }
    setBusy(true);
    const result = await onSave(text.trim());
    setBusy(false);
    if (result) {
      setError(result);
    }
  };
  return (
    <div className="kb-edbox">
      <label className="kb-visually-hidden" htmlFor={inputId}>{noteLabel ?? 'Block text'}</label>
      <textarea
        id={inputId}
        ref={input}
        disabled={busy}
        placeholder={noteLabel ? 'What you want to remember about this page, in your words' : undefined}
        className={noteLabel ? "w51-note__ed" : "kb-edbox__text"}
        value={text}
        rows={Math.min(10, Math.max(noteLabel ? 5 : 3, Math.ceil(text.length / 60)))}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(); }
        }}
        autoFocus
      />
      {/* D-11: a diagram in the block is edited as its Mermaid text with a live preview. */}
      <DiagramPreviews text={text} />
      <div className={noteLabel ? "w51-note__a" : "kb-edbox__row"}>
        <span className="kb-edbox__note">
          {agentBlock ? 'The edited block becomes yours — the agent won’t rewrite it.' : 'Your note is never changed by the agent.'}
        </span>
        <span className="kb-head__spacer" />
        <Button size="sm" variant="quiet" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button size="sm" variant="fill" busy={busy} onClick={() => void save()}>Save</Button>
      </div>
      {error && <p className="kb-inline-error" role="alert">{error}</p>}
      {onRecheck && (
        <button type="button" className="kb-linkbtn" onClick={onRecheck}>
          <Icon name="models" size={13} />Ask the agent to re-check against sources
        </button>
      )}
    </div>
  );
}

/** Deleting a connection SKAZ wrote is remembered: the pair is never suggested again, so it asks first. */
function DeleteConnectionDialog({ open, onClose, onDelete }: { open: boolean; onClose: () => void; onDelete: () => Promise<string | null> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal open={open} onClose={onClose} title="Delete this connection?" className="kb-confirm" testId="confirm-delete-connection">
      <div className="kb-confirm__body">
        <p>SKAZ won’t suggest it again.</p>
      </div>
      <footer className="kb-confirm__foot">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="danger" busy={busy} onClick={() => {
          setBusy(true);
          void onDelete().then(onClose, () => undefined).finally(() => setBusy(false));
        }}>Delete</Button>
      </footer>
    </Modal>
  );
}

function Block({ pageId, block, label, actions, proposals }: {
  pageId: string; block: KbBlock; label: boolean; actions: BlockActions; proposals?: Array<Proposal>;
}) {
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const edited = isEditedByUser(block);
  const busy = actions.rechecking(block.id);
  const failure = busy ? null : actions.failure(block.id);
  const agentBlock = block.owner !== 'user';
  const connection = isSkazConnection(block);
  const run = async (work: () => Promise<string | null>) => {
    setError(null);
    const result = await work();
    if (result) {
      setError(result);
    }
    return result;
  };
  return (
    <div className={`kb-block kb-block--${block.kind}`} data-block-id={block.id} data-target-key={block.id}>
      {(label || edited) && (
        <div className="kb-block__label"><ClaimLabel kind={block.kind} edited={edited} /></div>
      )}
      {editing ? (
        <BlockEditor
          initial={readableBlockText(block.text)}
          agentBlock={agentBlock}
          onCancel={() => setEditing(false)}
          onSave={async (text) => {
            const result = await actions.edit(block, text);
            if (!result) {
              setEditing(false);
            }
            return result;
          }}
          onRecheck={agentBlock ? () => { setEditing(false); void run(() => actions.recheck(block)); } : undefined}
        />
      ) : (
        <div className={proposals?.length ? "kb-block__body wk-disputed" : "kb-block__body"}>
          <BlockMarkdown block={block} quote={{ source: 'page', id: pageId, block_id: block.id }} />
          {block.citations.length > 0 && (
            <span className="kb-block__cites">
              <SourceMarks citations={block.citations} />
              <OutdatedFootnote pageId={pageId} blockId={block.id} citations={block.citations} />
            </span>
          )}
        </div>
      )}
      {!editing && !busy && block.owner !== 'user' && proposals?.map((proposal) => (
        <PageCorrection key={proposal.part.id} proposal={proposal} onChange={actions.reload} />
      ))}
      {!editing && !busy && (canEdit(block) || block.owner === 'user' || connection) && (
        <div className="kb-block__icons">
          {canEdit(block) && <IconButton icon="pencil" size="sm" label="Edit block" className="kb-block__edit" onClick={() => setEditing(true)} />}
          {block.owner === 'user' && (
            <IconButton icon="trash" size="sm" label="Delete note" className="kb-block__edit" onClick={() => void run(() => actions.remove(block))} />
          )}
          {connection && (
            <IconButton icon="trash" size="sm" label="Delete connection" className="kb-block__edit" onClick={() => setConfirmDelete(true)} />
          )}
        </div>
      )}
      {connection && (
        <DeleteConnectionDialog open={confirmDelete} onClose={() => setConfirmDelete(false)}
          onDelete={() => run(() => actions.remove(block))} />
      )}
      {!editing && (busy || edited) && (
        <div className="kb-block__tools">
          {busy && <span className="kb-block__busy"><Spinner label="Re-checking against sources" size="sm" />Re-checking against sources…</span>}
          {edited && !busy && (
            <button type="button" className="kb-linkbtn" onClick={() => void run(() => actions.recheck(block))}>
              <Icon name="models" size={13} />Ask the agent to re-check against sources
            </button>
          )}
        </div>
      )}
      {!editing && failure && (
        <RecheckFailed failure={failure} onDismiss={() => actions.dismissFailure(block.id)}
          onRetry={() => void run(() => actions.recheck(block))} />
      )}
      {error && <p className="kb-inline-error" role="alert">{error}</p>}
    </div>
  );
}

function PageBody({ page, actions, noteOpen, setNoteOpen, addNote }: {
  page: KbPage;
  actions: BlockActions;
  noteOpen: 'new' | 'edit' | null;
  setNoteOpen: (open: 'new' | 'edit' | null) => void;
  addNote: (text: string) => Promise<string | null>;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const corrections = usePageCorrections(page.id);
  const mine = page.blocks.filter((b) => b.kind === 'user_note' && b.owner === 'user');
  const latest = mine.at(-1);
  const editing = noteOpen === 'edit' ? latest : undefined;
  const noteTitle = page.kind === 'note' ? 'Your note' : 'My note';
  const lead = page.kind === 'concept' && page.blocks.find((b,i) => i === 0 && (b.kind === 'explanation' || b.kind === 'from_source') && b.owner === 'agent' && !b.citations.length && !corrections.has(b.id));
  const sections = groupSections(page.blocks.filter(b => b !== editing && b !== lead));
  // Numbers follow the reading order of the whole page, collapsed sections included.
  const sources = useMemo(() => indexSources(groupSections(page.blocks).flatMap((s) => s.blocks.flatMap((b) => b.citations))), [page.blocks]);
  const toggle = (key: string) => setCollapsed((s) => {
    const next = new Set(s);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    return next;
  });
  const sectionView = (section: (typeof sections)[number]) => {
    const open = !collapsed.has(section.key);
    const title = section.title ?? (section.kind ? CLAIM_LABEL[section.kind] : 'Summary');
    const headId = `kb-sec-${section.key.replaceAll(/\W+/g, '-')}`;
    return (
      <section key={section.key} className={section.kind === 'user_note' ? 'wk-sec w51-note' : 'wk-sec'} aria-labelledby={headId}>
        <div className="wk-sec__h">
          <h3 id={headId}>
            <button type="button" className="kb-psec__toggle" aria-expanded={open} onClick={() => toggle(section.key)}>
              <span className="kb-psec__title">{title}</span>
            </button>
          </h3>
          {section.kind && (namesItsKind(section)
            ? <Icon name={CLAIM_ICON[section.kind]} size={13} className="kb-psec__kind" />
            : <ClaimLabel kind={section.kind} />)}
          {!noteOpen && latest && section.blocks.includes(latest) && (
            <Button size="sm" variant="outline" onClick={() => setNoteOpen('edit')}>Edit</Button>
          )}
          <Icon name="chevronDown" size={13} className={`kb-psec__chev${open ? '' : ' is-closed'}`} />
        </div>
        {open && (
          <div className="wk-body t-read">
            {section.blocks.map((b) => (
              <Block key={b.id} pageId={page.id} block={b} proposals={corrections.get(b.id)} label={section.kind === null && b.kind !== 'from_source' && !isNavigation(b)} actions={actions} />
            ))}
          </div>
        )}
      </section>
    );
  };
  return (
    <>
      {page.is_analysis_source_forbidden && (
        <div className="kb-note-box" role="note">
          <Icon name="models" size={14} />
          <span><b>Not a source.</b> Saved from a chat. The agent reads it for orientation but cites only the original materials.</span>
        </div>
      )}
      {sections.length === 0 && !lead && !noteOpen && (
        <EmptyState icon="wiki" title="This page has no statements yet" compact />
      )}
      <SourcesProvider index={sources}>
        {lead && <div className="wk-lead">
          <Block block={lead} pageId={page.id} label={false} actions={actions} />
        </div>}
        {page.kind === 'concept' && <PageClaims blocks={page.blocks} disputed={new Set(corrections.keys())} />}
        <PageFreshnessProvider pageId={page.id}>
          {sections.filter((section) => section.kind !== 'user_note').map(sectionView)}
          <SourcesRow index={sources} />
          {sections.filter((section) => section.kind === 'user_note').map(sectionView)}
        </PageFreshnessProvider>
      </SourcesProvider>
      {!latest && !noteOpen && (
        <section className="wk-sec w51-note" aria-label={noteTitle}>
          <div className="wk-sec__h">
            <h3>{noteTitle}</h3>
            <Button size="sm" variant="outline" onClick={() => setNoteOpen('edit')}>Write</Button>
          </div>
          <p className="kb-doc__meta">No note yet. A note here is yours and stays as you wrote it.</p>
        </section>
      )}
      {noteOpen && (
        <section className="wk-sec w51-note" aria-label={editing ? noteTitle : 'New note'}>
          <h3 className="wk-sec__h"><span className="kb-psec__title">{noteTitle}</span></h3>
          <BlockEditor key={editing?.id ?? noteOpen} initial={editing?.text ?? ''} noteLabel={noteOpen === 'edit' ? noteTitle : undefined}
            agentBlock={false} onCancel={() => setNoteOpen(null)}
            onSave={async (text) => {
              const result = editing ? await actions.edit(editing, text) : await addNote(text);
              if (!result) {
                setCollapsed((previous) => {
                  const notes = groupSections(page.blocks).filter((section) => section.kind === 'user_note');
                  return new Set([...previous].filter((key) => !notes.some((section) => section.key === key)));
                });
                setNoteOpen(null);
              }
              return result;
            }} />
        </section>
      )}
      {(page.related.length > 0 || page.mentioned_in.length > 0) && (
        <footer className="kb-pfoot">
          {page.related.length > 0 && (
            <>
              <h3 className="kb-pfoot__head">Related</h3>
              <div className="kb-chips">{page.related.map((p) => <PageChip key={p.id} page={p} />)}</div>
            </>
          )}
          {page.mentioned_in.length > 0 && (
            <>
              <h3 className="kb-pfoot__head">Mentioned in</h3>
              <div className="kb-chips">{page.mentioned_in.map((p) => <PageChip key={p.id} page={p} />)}</div>
            </>
          )}
        </footer>
      )}
    </>
  );
}

/** What a reader sees of a page's content: a change here is a change worth showing. */
function pageContent(page: KbPage): string {
  return JSON.stringify([page.title, page.blocks.map((b) => [b.id, b.kind, b.text])]);
}

const FINDER_FAILED = 'Finder couldn’t show this page. It may have been moved or deleted.';

/** Wiki page in the right panel (v7–v8, decisions 20–22). */
export function PageView({ target, nonce }: { target: DocTarget; nonce: number }) {
  const { client, chats, bridge } = useServices();
  const askAbout = useAskAbout();
  const make = useMakeStudy();
  const [catalogue, setCatalogue] = useState(false);
  const [creatingDeck, setCreatingDeck] = useState(false);
  const sheet = usePrefs(s => s.section === 'wiki');
  const openGraph = useUi((s) => s.openGraph);
  const openDocument = useUi((s) => s.openDocument);
  const tone = useFolderTone();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState<'new' | 'edit' | null>(null);
  const [jobs, setJobs] = useState<Record<string, string>>({});
  const [failures, setFailures] = useState<Record<string, RecheckFailure>>({});
  const closeDoc = useUi((s) => s.closeDoc);
  const obsidian = useOpenInObsidian();
  const [dialog, setDialog] = useState<PageDialog>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [finderError, setFinderError] = useState<string | null>(null);
  const { state, reload, set } = useLoad(target.id, async () => await client.call('GET /kb/wiki/pages/{page_id}', { path: { page_id: target.id } })
    .catch((error: unknown) => {
      // Gone from the wiki: retrying can't help (QA D5); chats on screen mark their chips to it.
      if (error instanceof KbApiError && error.status === 404) {
        chats.getState().forget({ page: target.id });
        throw new KbApiError(404, PAGE_GONE);
      }
      throw error;
    }));
  const page = state.value;

  /*
   * Stage 6 B6 PixelTransition: only when the agent changed THIS open page — a re-check the user asked
   * for finished («done») and the page read again came back with different content. The flag lives
   * until the next page value lands (then it is spent either way); the user's own edits clear it.
   */
  const agentChanged = useRef(false);
  useEffect(() => { agentChanged.current = false; }, [page]);
  const plays = useCallback((shown: KbPage | null, next: KbPage | null) => agentChanged.current && !!shown && !!next
    && shown.id === next.id && pageContent(shown) !== pageContent(next), []);
  const swap = usePixelSwap(page, plays, useMotionLevel());
  const shown = swap.shown;

  useInterval(Object.keys(jobs).length > 0, 1500, () => {
    for (const [blockId, jobId] of Object.entries(jobs)) {
      client.call('GET /kb/jobs/{job_id}', { path: { job_id: jobId } }).then((job: KbJob) => {
        if (job.state === 'running') {
          return;
        }
        setJobs((j) => { const next = { ...j }; delete next[blockId]; return next; });
        // A failed or stopped re-check says why next to the block (never a silent return).
        const failed = recheckFailure(job);
        if (failed) {
          setFailures((f) => ({ ...f, [blockId]: failed }));
        }
        if (job.state === 'done') { agentChanged.current = true; } // the agent may have rewritten the block
        reload();
      }, (error: unknown) => {
        setJobs((j) => { const next = { ...j }; delete next[blockId]; return next; });
        setFailures((f) => ({ ...f, [blockId]: { message: `SKAZ lost track of the re-check: ${errorText(error)}`, agentUnavailable: false } }));
      });
    }
  });

  const pathOf = (block: KbBlock) => ({ page_id: target.id, block_id: block.id });
  const actions: BlockActions = {
    reload,
    edit: async (block, text) => {
      agentChanged.current = false;
      try { set(await client.call('PUT /kb/wiki/pages/{page_id}/blocks/{block_id}', { path: pathOf(block), body: { text } })); return null; }
      catch (error) { return errorText(error); }
    },
    recheck: async (block) => {
      try {
        const job = await client.call('POST /kb/wiki/pages/{page_id}/blocks/{block_id}/recheck', { path: pathOf(block) });
        setFailures((f) => { const next = { ...f }; delete next[block.id]; return next; });
        setJobs((j) => ({ ...j, [block.id]: job.id }));
        return null;
      } catch (error) { return errorText(error); }
    },
    remove: async (block) => {
      agentChanged.current = false;
      try { set(await client.call('DELETE /kb/wiki/pages/{page_id}/blocks/{block_id}', { path: pathOf(block) })); return null; }
      catch (error) { return errorText(error); }
    },
    rechecking: (blockId) => blockId in jobs,
    failure: (blockId) => failures[blockId] ?? null,
    dismissFailure: (blockId) => setFailures((f) => { const next = { ...f }; delete next[blockId]; return next; }),
  };
  const addNote = async (text: string) => {
    agentChanged.current = false;
    try { set(await client.call('POST /kb/wiki/pages/{page_id}/blocks', { path: { page_id: target.id }, body: { text } })); return null; }
    catch (error) { return errorText(error); }
  };

  const kind = shown?.kind ?? 'concept';
  const { id: transcriptId, checking: checkingTranscript } = useNotesTranscript(shown);
  const targetKey = target.block_id ?? null;
  const focus = useReaderFocus(bodyRef, nonce, shown !== null || state.load === 'error', targetKey, checkingTranscript);
  useScrollTarget(bodyRef, targetKey, nonce, state.load === 'ready', typeof focus === 'object');
  const pageActions = <>
            {transcriptId && (
              <Button size="sm" variant="quiet" data-reader-action="transcript"
                onClick={() => openDocument({ type: 'material', id: transcriptId }, {
                  destination: 'notes', returnFocus: 'transcript', origin: document.activeElement,
                  preserveCloseFocus: true,
                })}>Transcript</Button>
            )}
            <WikiTermsButton />
            {page && <ShareButton label="Share page" target={{ kind: 'page', id: page.id }}
              text={() => [page.title, ...page.blocks.map((b) => b.text)].join('\n\n')} />}
            <IconButton icon="chats" label="Ask about page" disabled={!page}
              onClick={() => page && askAbout({ type: 'page', id: page.id, title: page.title })} />
            {page?.kind !== 'deck' && page?.kind !== 'test' && (
              <IconButton icon="newChat" label="My note" disabled={!page} aria-pressed={!!noteOpen}
                onClick={() => setNoteOpen('new')} />
            )}
  </>;
  const pageMenu = <>
            <IconButton ref={moreRef} icon="more" label="Page actions" aria-haspopup="menu" aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)} />
            <Menu open={menuOpen} onClose={() => setMenuOpen(false)} anchorRef={moreRef} label="Page actions" className="kb-reader-menu" items={[
              { id: 'graph', label: 'Show the graph', icon: 'graph', onSelect: () => openGraph(page?.id) },
              ...(page && page.kind !== 'deck' && page.kind !== 'test' ? [
                { id: 'cards', label: 'Make cards from this', icon: 'deck' as const, onSelect: () => make('cards', [{ type: 'page', id: page.id, title: page.title }]) },
                { id: 'test', label: 'Make a test from this', icon: 'test' as const, onSelect: () => make('test', [{ type: 'page', id: page.id, title: page.title }]) },
              ] : []),
              { id: 'reload', label: 'Read the page again', icon: 'retry', onSelect: () => reload() },
              ...(obsidian.open && page ? [{ id: 'obsidian', label: 'Open in Obsidian', icon: 'external' as const, onSelect: () => void obsidian.open?.({ kind: 'page', id: page.id }) }] : []),
              ...(bridge.showInFinder && page ? [{ id: 'finder', label: 'Show in Finder', icon: 'folder' as const, onSelect: () => {
                setFinderError(null);
                void bridge.showInFinder?.({ kind: 'page', id: page.id }).then(
                  (ok) => { if (!ok) { setFinderError(FINDER_FAILED); } }, () => setFinderError(FINDER_FAILED));
              } }] : []),
              ...(page ? [
                { id: 'rename', label: 'Rename', icon: 'pencil' as const, onSelect: () => setDialog('rename') },
                { id: 'delete', label: 'Delete page…', icon: 'trash' as const, danger: true, onSelect: () => setDialog('delete') },
              ] : []),
            ]} />
  </>;
  return (
    <>
      {!sheet && <ReaderPanelHeader
        typeLabel={shown ? PAGE_KIND_LABEL[kind] : 'Wiki page'}
        typeIcon={PAGE_KIND_ICON[kind]}
        actions={(
          <>
            {pageActions}
          </>
        )}
        more={(
          <>
            {pageMenu}
          </>
        )}
      />}
      <div className="kb-pxstage" data-px={swap.phase === 'idle' ? undefined : swap.phase}>
      <div className={sheet ? "pg" : "kb-doc__body"} ref={bodyRef}>
        {state.load === 'loading' && !page && <div className="kb-doc__wait"><Spinner label="Opening the page" /></div>}
        {state.load === 'error' && (
          <Banner tone="error" title="Couldn’t open this page."
            actions={state.error === PAGE_GONE
              ? <Button size="sm" icon="close" onClick={closeDoc}>Close</Button>
              : <Button size="sm" icon="retry" onClick={reload}>Try again</Button>}>{state.error}</Banner>
        )}
        {obsidian.message && <p className="kb-page__notice">{obsidian.message}</p>}
        {finderError && <p className="kb-page__notice" role="alert">{finderError}</p>}
        {shown && (
          <article className={sheet ? 'pg-in read wk-page' : 'kb-doc__article kb-page'} data-page-kind={shown.kind}>
            {shown.kind !== 'deck' && shown.kind !== 'test' && (
              <div className="wk-crumbs">
                <button type="button" onClick={() => setCatalogue(true)}>Wiki</button>
                <Icon name="chevronRight" size={12} />
                <span>{KIND_LABEL[shown.kind]}</span>
                {catalogue && <Catalogue onClose={() => setCatalogue(false)} initial={shown.kind} />}
              </div>
            )}
            <header className="pg-head">
              <h1 className={sheet ? 'pg-title' : 'kb-doc__title'}>{shown.title}</h1>
              <div className="pg-meta">
                <span className="st" data-tone="line"><PaperIcon name={pageIcon[shown.kind]} />{PAGE_KIND_LABEL[shown.kind]}</span>
                {shown.updated_at && <span>Updated {relativeTime(shown.updated_at)}</span>}
                {shown.blocks.length > 0 && <span>{shown.blocks.every(b => b.owner === 'user') ? 'by you' : 'by the agent'}</span>}
                <span>{plural(shown.sources.length,'source')}</span>
              </div>
              {page && page.kind !== 'deck' && page.kind !== 'test' && (
                <div className="pg-actions">
                  <button className="ib" aria-label="History" onClick={() => setHistoryId(page.id)}><PaperIcon name="history" /></button>
                  <button className="ib" aria-label="New deck" onClick={() => setCreatingDeck(true)}><PaperIcon name="layers" /></button>
                  <button className="ib" aria-label="Delete page…" onClick={() => setDialog('delete')}><PaperIcon name="trash-2" /></button>
                  <button className="btn line sm" onClick={() => setNoteOpen('edit')}><PaperIcon name="pencil" />Edit my note</button>
                  {creatingDeck && <NewDeck initial={[page]} onClose={() => setCreatingDeck(false)} />}
                </div>
              )}
              {swap.played > 0 && (
                // B6: after the agent's change, said in words (the only cue at motion «off»). In the meta
                // row, beside «updated …», where a narrow panel has room (the header has its buttons).
                <span key={swap.played} className="kb-pxpill" role="status" aria-label="Updated by the agent">
                  <Icon name="check" size={12} />Updated by the agent
                </span>
              )}
            </header>
            {shown.kind === 'deck' ? <DeckPage page={shown} />
              : shown.kind === 'test' ? <TestPage page={shown} />
                : <PageBody page={shown} actions={actions} noteOpen={noteOpen} setNoteOpen={setNoteOpen} addNote={addNote} />}
            <footer className="paper-actions">
              {shown.folder_names.map((name,i) => <FolderTag key={name} name={name} tone={tone(shown.folders[i])} />)}
              {sheet && <>
            {pageActions}
            {pageMenu}
              </>}
            </footer>
          </article>
        )}
        {page && historyId === page.id && <PageHistory page={page} close={() => setHistoryId(null)} onRestore={set} />}
        {page && <RenamePageDialog page={page} open={dialog === 'rename'} onClose={() => setDialog(null)} onDone={set} />}
        {page && <DeletePageDialog page={page} open={dialog === 'delete'} onClose={() => setDialog(null)} />}
      </div>
      {(swap.phase === 'cover' || swap.phase === 'reveal') && <PixelCover phase={swap.phase} phaseAt={swap.phaseAt} rewindFrom={swap.rewindFrom} />}
      </div>
    </>
  );
}

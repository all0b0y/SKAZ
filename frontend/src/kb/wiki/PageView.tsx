import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DeckPage, TestPage } from '../study/DeckPage';
import { useMakeStudy } from '../study/makeFrom';
import { ShareButton } from '../ui/ShareButton';
import type { KbBlock, KbJob, KbPage } from '../../api/kb/types.gen';
import { errorText, KbApiError } from '../api/client';
import { AnswerMarkdown } from '../ui/AnswerMarkdown';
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
import { PaperMast } from '../document/PaperMast';
import { PaperConnections } from './PaperConnections';
import { SourceCard } from '../cite/SourceCard';
import { where } from '../cite/SourceMarks';
import { indexSources } from '../cite/sources';
import { OutdatedFootnote, PageFreshnessProvider } from '../material/OutdatedFootnote';
import { useOpenInObsidian } from '../document/fileActions';
import { DeletePageDialog, RenamePageDialog } from './PageDialogs';
import type { PageDialog } from './PageDialogs';
import { DiagramPreviews } from '../ui/markdown/Diagram';
import { WikiTermsButton } from './WikiTermsButton';
import { ClaimLabel } from './ClaimLabel';
import { documentTitleMark, HeadingMark, headingLineClass } from '../document/headingAccents041/headingAccents';
import { useMotionLevel } from '../ui/motionLevel';
import { usePixelSwap } from '../fx/pixel/usePixelSwap';
import { PixelCover } from '../fx/pixel/PixelCover';

const NO_CITES: Array<never> = [];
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
      <AnswerMarkdown content={blockMarkdown(block.text, block.links, block.owner !== 'user')} citations={NO_CITES}
        activeSessionId={null} onCite={() => undefined} inAppLink={inAppLink} />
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

function BlockEditor({ initial, agentBlock, onSave, onCancel, onRecheck }: {
  initial: string;
  agentBlock: boolean;
  onSave: (text: string) => Promise<string | null>;
  onCancel: () => void;
  onRecheck?: () => void;
}) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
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
      <label className="kb-visually-hidden" htmlFor="kb-block-editor">Block text</label>
      <textarea
        id="kb-block-editor"
        className="kb-edbox__text"
        value={text}
        rows={Math.min(10, Math.max(3, Math.ceil(text.length / 60)))}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(); }
        }}
        autoFocus
      />
      {/* D-11: a diagram in the block is edited as its Mermaid text with a live preview. */}
      <DiagramPreviews text={text} />
      <div className="kb-edbox__row">
        <span className="kb-edbox__note">
          {agentBlock ? 'The edited block becomes yours — the agent won’t rewrite it.' : 'Your note is never changed by the agent.'}
        </span>
        <span className="kb-head__spacer" />
        <Button size="sm" variant="quiet" onClick={onCancel}>Cancel</Button>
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
        <Button variant="danger" busy={busy} onClick={async () => {
          setBusy(true);
          await onDelete();
          setBusy(false);
          onClose();
        }}>Delete</Button>
      </footer>
    </Modal>
  );
}

function Block({ pageId, block, label, actions }: { pageId: string; block: KbBlock; label: boolean; actions: BlockActions }) {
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
        <div className="kb-block__body">
          <BlockMarkdown block={block} quote={{ source: 'page', id: pageId, block_id: block.id }} />
          {block.citations.length > 0 && (
            <span className="kb-block__cites">
              <SourceMarks citations={block.citations} />
              <OutdatedFootnote pageId={pageId} blockId={block.id} citations={block.citations} />
            </span>
          )}
        </div>
      )}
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
  noteOpen: boolean;
  setNoteOpen: (open: boolean) => void;
  addNote: (text: string) => Promise<string | null>;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const sections = groupSections(page.blocks);
  // Numbers follow the reading order of the whole page, collapsed sections included.
  const sources = useMemo(() => indexSources(groupSections(page.blocks).flatMap((s) => s.blocks.flatMap((b) => b.citations))), [page.blocks]);
  const concept = page.kind === 'concept';
  const lead = concept ? sections.flatMap(section => section.blocks).find(b => b.kind === 'from_source') : undefined;
  const standaloneLead = lead && sections.some(section => section.blocks.includes(lead) && section.blocks.length > 1) ? lead : undefined;
  const pull = concept ? sources.list.flatMap(e => e.quotes).find(c => c.available && c.quote) : undefined;
  const toggle = (key: string) => setCollapsed((s) => {
    const next = new Set(s);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    return next;
  });
  return (
    <>
      {page.is_analysis_source_forbidden && (
        <div className="kb-note-box" role="note">
          <Icon name="models" size={14} />
          <span><b>Not a source.</b> Saved from a chat. The agent reads it for orientation but cites only the original materials.</span>
        </div>
      )}
      {sections.length === 0 && !noteOpen && (
        <EmptyState icon="wiki" title="This page has no statements yet" compact />
      )}
      <SourcesProvider index={sources} scope={concept ? { kind: 'page', pageId: page.id } : undefined}>
        <PageFreshnessProvider pageId={page.id}>
        {standaloneLead && !sections.some(section => section.blocks.includes(standaloneLead) && collapsed.has(section.key)) && <div className="kb-paper-dek"><Block pageId={page.id} block={standaloneLead} label={false} actions={actions} /></div>}
        {sections.map((section) => {
          const blocks = section.blocks.filter(b => b !== standaloneLead);
          if (!blocks.length) { return null; }
          const open = !collapsed.has(section.key);
          const title = section.title ?? (section.kind ? CLAIM_LABEL[section.kind] : 'Summary');
          const headId = `kb-sec-${section.key.replaceAll(/\W+/g, '-')}`;
          return (
            <section key={section.key} className={`kb-psec${section.kind ? ` kb-psec--${section.kind}` : ''}`} aria-labelledby={headId}>
              <h3 className="kb-psec__head" id={headId}>
                <button type="button" className="kb-psec__toggle" aria-expanded={open} onClick={() => toggle(section.key)}>
                  <Icon name="chevronDown" size={13} className={`kb-psec__chev${open ? '' : ' is-closed'}`} />
                  {section.kind && namesItsKind(section) && <Icon name={CLAIM_ICON[section.kind]} size={13} className="kb-psec__kind" />}
                  {/* G1: one star before each main section — decorative ink beside the chevron,
                      never part of the toggle's name, the collapse state or a selection. */}
                  <HeadingMark kind="star" />
                  <span className="kb-psec__title">{title}</span>
                </button>
                {section.kind && !namesItsKind(section) && <ClaimLabel kind={section.kind} />}
              </h3>
              {open && (
                <div className={'kb-psec__body' + (concept && blocks.length === 1 && blocks[0] === lead ? ' kb-paper-dek' : concept && section.blocks.some(b => b.kind === 'from_source') ? ' kb-paper-columns' : '')}>
                  {blocks.map((b) => (
                    <Block key={b.id} pageId={page.id} block={b} label={section.kind === null && b.kind !== 'from_source' && !isNavigation(b)} actions={actions} />
                  ))}
                  {pull && blocks.some(b => b.kind === 'from_source') && section === sections.find(group => group.blocks.some(b => b !== lead && b.kind === 'from_source')) &&
                    <blockquote className="kb-paper-pull"><p>{pull.quote}</p><cite>{[pull.material_title, where(pull)].filter(Boolean).join(' · ')}</cite></blockquote>}
                </div>
              )}
            </section>
          );
        })}
        </PageFreshnessProvider>
      </SourcesProvider>
      {noteOpen && (
        <section className="kb-psec kb-psec--user_note" aria-label="New note">
          <h3 className="kb-psec__head"><span className="kb-psec__title">My note</span><ClaimLabel kind="user_note" /></h3>
          <BlockEditor initial="" agentBlock={false} onCancel={() => setNoteOpen(false)}
            onSave={async (text) => {
              const result = await addNote(text);
              if (!result) {
                setNoteOpen(false);
              }
              return result;
            }} />
        </section>
      )}
      {concept && <PaperConnections id={page.id} />}
      {concept && sources.list.length ? <section className="kb-paper-brief" aria-label="Sources" data-reader-sources>
        <h3>Sources · {sources.list.length}</h3>
        {sources.list.map(entry => entry.quotes[0] && <SourceCard key={entry.key} entry={entry} citation={entry.quotes[0]} scope={'page-' + page.id} />)}
      </section> : <SourcesRow index={sources} />}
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
  const expanded = useUi((s) => s.docExpanded);
  const openGraph = useUi((s) => s.openGraph);
  const openDocument = useUi((s) => s.openDocument);
  const tone = useFolderTone();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [jobs, setJobs] = useState<Record<string, string>>({});
  const [failures, setFailures] = useState<Record<string, RecheckFailure>>({});
  const closeDoc = useUi((s) => s.closeDoc);
  const obsidian = useOpenInObsidian();
  const [dialog, setDialog] = useState<PageDialog>(null);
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
  return (
    <>
      <ReaderPanelHeader
        typeLabel={shown ? PAGE_KIND_LABEL[kind] : 'Wiki page'}
        typeIcon={PAGE_KIND_ICON[kind]}
        actions={(
          <>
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
              <IconButton icon="newChat" label="My note" disabled={!page} aria-pressed={noteOpen}
                onClick={() => setNoteOpen(true)} />
            )}
          </>
        )}
        more={(
          <>
            <IconButton ref={moreRef} icon="more" label="Page actions" aria-haspopup="menu" aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)} />
            <Menu open={menuOpen} onClose={() => setMenuOpen(false)} anchorRef={moreRef} label="Page actions" className="kb-reader-menu" items={[
              { id: 'graph', label: 'Show the graph', icon: 'graph', onSelect: () => openGraph(page?.id) },
              ...(page && page.kind !== 'deck' && page.kind !== 'test' ? [
                { id: 'cards', label: 'Make cards from this', icon: 'deck' as const, onSelect: () => make('cards', [{ type: 'page', id: page.id, title: page.title }]) },
                { id: 'test', label: 'Make a test from this', icon: 'test' as const, onSelect: () => make('test', [{ type: 'page', id: page.id, title: page.title }]) },
              ] : []),
              { id: 'reload', label: 'Read the page again', icon: 'retry', onSelect: () => reload() },
              ...(obsidian.open && page ? [{ id: 'obsidian', label: 'Open in Obsidian', icon: 'external' as const, onSelect: () => void obsidian.open!({ kind: 'page', id: page.id }) }] : []),
              ...(bridge.showInFinder && page ? [{ id: 'finder', label: 'Show in Finder', icon: 'folder' as const, onSelect: () => {
                setFinderError(null);
                void bridge.showInFinder!({ kind: 'page', id: page.id }).then(
                  (ok) => { if (!ok) { setFinderError(FINDER_FAILED); } }, () => setFinderError(FINDER_FAILED));
              } }] : []),
              ...(page ? [
                { id: 'rename', label: 'Rename', icon: 'pencil' as const, onSelect: () => setDialog('rename') },
                { id: 'delete', label: 'Delete page…', icon: 'trash' as const, danger: true, onSelect: () => setDialog('delete') },
              ] : []),
            ]} />
          </>
        )}
      />
      <div className="kb-pxstage" data-px={swap.phase === 'idle' ? undefined : swap.phase}>
      <div className="kb-doc__body" ref={bodyRef}>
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
          <article className={`kb-doc__article kb-page${shown.kind === 'concept' ? ' kb-paper kb-paper-concept' : ''}${expanded ? ' is-wide' : ''}`} data-page-kind={shown.kind} aria-label={shown.kind === 'concept' ? 'Wiki page: ' + shown.title : undefined}>
            {shown.kind === 'concept' && <PaperMast title="Wiki" meta={shown.updated_at ? 'Concept · updated ' + relativeTime(shown.updated_at) : 'Concept'} />}
            {shown.kind === 'concept' && shown.folder_names.length > 0 && <div className="kb-paper-kicker">
              {shown.folder_names.map((name, i) => <FolderTag key={name} name={name} tone={tone(shown.folders[i])} />)}
            </div>}
            {/* G1: the open document's decorative mark — `@` for a wiki page, a star for Notes —
                ink, never text: the accessible name, copies and exports keep the title's words. */}
            <h2 className={`kb-doc__title ${headingLineClass}`}>
              <HeadingMark kind={documentTitleMark(shown.kind)} size="title" />
              <span>{shown.title}</span>
            </h2>
            <div className="kb-page__meta">
              {shown.kind !== 'concept' && shown.folder_names.map((name, i) => <FolderTag key={name} name={name} tone={tone(shown.folders[i])} />)}
              <span className="kb-doc__meta">
                {[plural(shown.folder_names.length, 'folder'), plural(shown.sources.length, 'source'),
                  shown.updated_at ? `updated ${relativeTime(shown.updated_at)}` : ''].filter(Boolean).join(' · ')}
              </span>
              {swap.played > 0 && (
                // B6: after the agent's change, said in words (the only cue at motion «off»). In the meta
                // row, beside «updated …», where a narrow panel has room (the header has its buttons).
                <span key={swap.played} className="kb-pxpill" role="status" aria-label="Updated by the agent">
                  <Icon name="check" size={12} />Updated by the agent
                </span>
              )}
            </div>
            {shown.kind === 'deck' ? <DeckPage page={shown} />
              : shown.kind === 'test' ? <TestPage page={shown} />
                : <PageBody page={shown} actions={actions} noteOpen={noteOpen} setNoteOpen={setNoteOpen} addNote={addNote} />}
          </article>
        )}
        {page && <RenamePageDialog page={page} open={dialog === 'rename'} onClose={() => setDialog(null)} onDone={set} />}
        {page && <DeletePageDialog page={page} open={dialog === 'delete'} onClose={() => setDialog(null)} />}
      </div>
      {(swap.phase === 'cover' || swap.phase === 'reveal') && <PixelCover phase={swap.phase} phaseAt={swap.phaseAt} rewindFrom={swap.rewindFrom} />}
      </div>
    </>
  );
}

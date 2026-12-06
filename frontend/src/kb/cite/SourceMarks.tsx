import { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { KbCitation } from '../../api/kb/types.gen';
import { Icon, Popover } from '../ui';
import { clock } from '../ui/time';
import { citationRef, useOpenDocument } from '../state/document';
import { useLibrary, useServices, useUi } from '../state/context';
import { useFolderTone } from '../document/parts';
import { ChipStipple } from '../fx/stipple';
import { excerpt, useFragmentText } from './fragments';
import { useCitationPair } from './useCitationPair';
import { claimSources, indexSources } from './sources';
import type { SourceEntry, SourceIndex } from './sources';

/** The numbering of one answer / one wiki page; marks outside a provider number themselves. */
const SourcesContext = createContext<SourceIndex | null>(null);
export type CitationScope = { kind: 'answer'; chatId: string; messageId: string } | { kind: 'page'; pageId: string };
const ScopeContext = createContext<CitationScope | undefined>(undefined);

export function SourcesProvider({ index, scope, children }: { index: SourceIndex; scope?: CitationScope; children: ReactNode }) {
  return <SourcesContext.Provider value={index}><ScopeContext.Provider value={scope}>{children}</ScopeContext.Provider></SourcesContext.Provider>;
}

const CLOSE_DELAY_MS = 160;

export function where(c: KbCitation): string | null {
  if (c.start_ms !== null) {
    return clock(c.start_ms);
  }
  if (c.page !== null) {
    return `p. ${c.page}`;
  }
  // An article or a pasted text: the paragraph, as the .md label says (QA C13).
  if (typeof c.index === 'number') {
    return `¶ ${c.index}`;
  }
  return null;
}

/**
 * One cited place: page/time, then the exact words as a quote — or, when the answer gave none,
 * the start of the cited fragment (read lazily), labelled "Fragment".
 */
function QuoteItem({ citation: c, onOpen }: { citation: KbCitation; onOpen: (c: KbCitation) => void }) {
  const at = where(c);
  const scope = useContext(ScopeContext);
  const fragment = useFragmentText(c.material_id, c.seg, !c.quote, scope?.kind === 'answer');
  const action = c.quote ? 'Open at quote' : 'Open at fragment';
  return (
    <div className="kb-srcpop__item">
      {at && (
        <div className="kb-srcpop__meta">
          {c.start_ms !== null && <Icon name="play" size={11} />}
          <span>{at}</span>
        </div>
      )}
      {c.quote ? <blockquote className="kb-srcpop__quote">{c.quote}</blockquote> : (
        <div className="kb-srcpop__frag" aria-busy={fragment.state === 'loading'}>
          <span className="kb-srcpop__fraglabel">Fragment</span>
          {fragment.state === 'ready' && <p className="kb-srcpop__fragtext">{excerpt(fragment.text)}</p>}
          {fragment.state === 'loading' && <p className="kb-srcpop__fragtext is-wait">Reading the fragment…</p>}
          {fragment.state === 'missing' && <p className="kb-srcpop__fragtext is-wait">The fragment’s text couldn’t be read.</p>}
        </div>
      )}
      <button type="button" className="kb-srcpop__open" aria-label={`${action}${at ? `, ${at}` : ''}`} onClick={() => onOpen(c)}>
        {action}<Icon name="chevronRight" size={12} />
      </button>
    </div>
  );
}

function SourcePopup({ entry, quotes, titleId, onOpen }: {
  entry: SourceEntry;
  quotes: Array<KbCitation>;
  titleId: string;
  onOpen: (c: KbCitation) => void;
}) {
  return (
    <div className="kb-srcpop">
      <div className="kb-srcpop__title">
        <Icon name={entry.recording ? 'play' : 'pdf'} size={13} />
        <span id={titleId} title={entry.title}>{entry.title}</span>
      </div>
      {!entry.available ? (
        <p className="kb-srcpop__gone"><Icon name="error" size={12} />This source is no longer available.</p>
      ) : quotes.map((c) => <QuoteItem key={`${c.seg}:${c.quote ?? ''}`} citation={c} onOpen={onOpen} />)}
    </div>
  );
}

/**
 * One source: the trigger (a number mark in the text or an item of the Sources row) and its popup.
 * Hover or keyboard focus shows the popup; a click pins it (focus moves in); Escape or an outside
 * click closes it and focus comes back to the trigger.
 */
function SourceTrigger({ entry, quotes, row = false }: { entry: SourceEntry; quotes: Array<KbCitation>; row?: boolean }) {
  const open = useOpenDocument();
  const scope = useContext(ScopeContext);
  const pairScope = scope?.kind === 'answer' ? JSON.stringify(['answer', scope.chatId, scope.messageId]) : scope && 'page-' + scope.pageId;
  const pair = useCitationPair(row ? undefined : pairScope, entry.key);
  const [keyboard, setKeyboard] = useState(false);
  const answerNumber = !row && scope?.kind === 'answer';
  const openSources = useUi(s => s.openSources);
  const { chats } = useServices();
  const ref = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const [state, setState] = useState<'closed' | 'peek' | 'pinned'>('closed');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Focus coming back to the trigger after a close must not peek the popup open again.
  const quiet = useRef(false);
  const cancel = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } };
  useEffect(() => cancel, []);
  const peek = () => { cancel(); setState((s) => (s === 'pinned' ? s : 'peek')); };
  const leave = () => {
    cancel();
    timer.current = setTimeout(() => setState((s) => (s === 'peek' ? 'closed' : s)), CLOSE_DELAY_MS);
  };
  const close = () => {
    cancel();
    quiet.current = true;
    setTimeout(() => { quiet.current = false; }, 0);
    setState('closed');
  };
  const inside = (node: EventTarget | null) => node instanceof Node && !!popRef.current?.parentElement?.contains(node);
  const label = `Source ${entry.n}: ${entry.title}${entry.available ? '' : ' (no longer available)'}`;
  return (
    <>
      <button
        ref={ref}
        {...pair}
        type="button"
        className={`${row ? 'kb-srcs__item' : 'kb-cn'}${entry.available ? '' : ' is-gone'}${state !== 'closed' ? ' is-on' : ''}`}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={state !== 'closed'}
        data-source={entry.n}
        onMouseEnter={() => { setKeyboard(false); peek(); }}
        onMouseLeave={leave}
        data-reader-citation={entry.key}
        onFocus={(event) => {
          if (!quiet.current && !event.currentTarget.hasAttribute('data-reader-restoring-focus')) {
            setKeyboard(event.currentTarget.matches(':focus-visible'));
            peek();
          }
        }}
        onBlur={(e) => { if (state === 'peek' && !inside(e.relatedTarget)) { close(); } }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && state !== 'closed') { e.preventDefault(); e.stopPropagation(); close(); }
        }}
        onClick={event => {
          cancel();
          if (answerNumber) {
            setKeyboard(event.detail === 0);
            close();
            openSources(scope.chatId, scope.messageId, event.currentTarget, quotes);
          } else {
            setState(s => s === 'pinned' ? 'closed' : 'pinned');
          }
        }}
      >
        {row ? (
          <>
            <b className="kb-srcs__n">{entry.n}</b>
            <Icon name={entry.recording ? 'play' : 'pdf'} size={12} />
            <span className="kb-srcs__title">{entry.title}</span>
          </>
        ) : entry.n}
        {/* Decorative dots behind the chip while it is hovered or focused (aria-hidden, no text). */}
        <ChipStipple on={state !== 'closed'} />
      </button>
      <Popover open={state !== 'closed'} onClose={close} anchorRef={ref} label={entry.title}
        selectMotion={answerNumber ? keyboard ? 'instant' : 'pointer' : undefined} autoFocus={state === 'pinned'} className="kb-srcpop-wrap kb-reader-citation-preview">
        <div
          ref={popRef}
          onMouseEnter={peek}
          onMouseLeave={() => { if (state === 'peek') { leave(); } }}
          onBlur={(e) => { if (state === 'pinned' && !inside(e.relatedTarget) && e.relatedTarget !== ref.current && e.relatedTarget) { close(); } }}
        >
          <SourcePopup entry={entry} quotes={quotes} titleId={titleId} onOpen={(c) => {
            const trigger = ref.current;
            const blockId = row ? null : trigger?.closest<HTMLElement>('[data-block-id]')?.dataset.blockId;
            const fromPage = trigger?.closest('#kb-doc[data-view="page"]');
            const fromChat = trigger?.closest('[data-pane="center"][aria-label="Chat"]');
            const chatId = fromChat ? chats.getState().currentId : null;
            const origin = document.activeElement;
            close();
            open(citationRef(c), {
              destination: 'target', fullMaterial: true,
              returnFocus: fromPage && blockId !== undefined ? { blockId, materialId: entry.key } : undefined,
              closeFocus: trigger && chatId ? { trigger, chatId } : undefined,
              origin,
            });
          }} />
        </div>
      </Popover>
    </>
  );
}

/** Number marks of one claim: one per source document, duplicates merged. */
export function SourceMarks({ citations }: { citations: ReadonlyArray<KbCitation> }) {
  const outer = useContext(SourcesContext);
  const index = useMemo(() => outer ?? indexSources(citations), [outer, citations]);
  const marks = claimSources(citations, index);
  if (marks.length === 0) {
    return null;
  }
  return (
    <span className="kb-cns">
      {marks.map(({ entry, quotes }) => <SourceTrigger key={entry.key} entry={entry} quotes={quotes} />)}
    </span>
  );
}

/** "Sources 1 [doc] Title …" at the end of a page. */
export function SourcesRow({ index }: { index: SourceIndex }) {
  if (index.list.length === 0) {
    return null;
  }
  return (
    <div className="kb-srcs" role="group" aria-label="Sources" data-reader-sources="">
      <span className="kb-srcs__head" aria-hidden="true">Sources</span>
      {index.list.map((entry) => <SourceTrigger key={entry.key} entry={entry} quotes={entry.quotes} row />)}
    </div>
  );
}

/**
 * The sources under a chat answer (U2-a): folded to "Sources · N" until the user opens them; the
 * choice is kept per answer across restarts. The numbers in the answer's text work either way.
 */
export function AnswerSourcesButton({ index, chatId, messageId }: { index: SourceIndex; chatId: string; messageId: string }) {
  const { ui, folds } = useServices();
  const button = useRef<HTMLButtonElement>(null);
  const recent = useLibrary(s => s.materials);
  const folderMaterials = useLibrary(s => s.folderMaterials);
  const tone = useFolderTone();
  const foldKey = 'sources:' + chatId + '/' + messageId;
  useEffect(() => {
    const trigger = button.current;
    if (!trigger) { return; }
    const owns = (view: ReturnType<typeof ui.getState>['right']) =>
      view?.kind === 'sources' && view.chatId === chatId && view.messageId === messageId;
    if (!ui.getState().right && !folds.getState().isFolded(foldKey, true)) {
      ui.getState().openSources(chatId, messageId, trigger, undefined, true);
    }
    return ui.subscribe((state, previous) => {
      if (owns(previous.right) && !owns(state.right)) { folds.getState().setFolded(foldKey, true); }
    });
  }, [ui, folds, chatId, messageId, foldKey]);
  const open = useUi(s => s.right?.kind === 'sources' && s.right.chatId === chatId && s.right.messageId === messageId);
  if (!index.list.length) { return null; }
  return <button type="button" ref={button} className="kb-srcs__toggle kb-paper-toggle" aria-label={'Sources · ' + index.list.length} aria-expanded={open} aria-controls={open ? 'kb-doc' : undefined}
    onClick={event => {
      if (open) { ui.getState().closeDoc(); }
      else { folds.getState().setFolded(foldKey, false); ui.getState().openSources(chatId, messageId, event.currentTarget); }
    }}>
    <Icon name="deck" size={13} />{index.list.length} {index.list.length === 1 ? 'source' : 'sources'}
    <span aria-hidden="true" className="kb-paper-toggle__dots">{index.list.slice(0, 4).map(entry => {
      const item = recent.find(m => m.id === entry.key) ?? folderMaterials.find(m => m.id === entry.key);
      const color = tone(item?.folder_id);
      return color && <i key={entry.key} className="kb-fdot" style={{ background: color }} />;
    })}</span>
  </button>;
}

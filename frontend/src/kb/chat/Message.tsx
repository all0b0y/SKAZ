import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AnimatePresence } from 'motion/react';
import { copyToClipboard } from '../../lib/clipboard';
import { hermesPolicyRefusal, HERMES_POLICY_UNAVAILABLE_TEXT } from '../api/hermesPolicy';
import type { KbAnswerBlockPart, KbAnswerFrame, KbCitation, KbMessage, KbMessageInput, KbMessagePart, KbWikiFixPart } from '../../api/kb/types.gen';
import { Button, Icon, IconButton, useCopied, useIconPlay } from '../ui';
import { EngineBadge } from '../ui/EngineBadge';
import { quoteAttrs } from '../ui/Selection';
import { platform, splitLinks } from '../composer/inlineLinks';
import { inputPieces, quoteLabel } from '../composer/editor';
import { useOpenDocument } from '../state/document';
import { useAgentUpdates, useLibrary, useServices } from '../state/context';
import { updateWait } from '../state/agentUpdates';
import { InlineMarkdown } from './Markdown';
import { ConnectionBlock, InlinePart } from './parts';
import { ChatSources, SourcesProvider } from '../cite/SourceMarks';
import { indexSources } from '../cite/sources';
import type { AnyMessagePart, KbPermissionPart, KbQuestionPart } from '../api/permissions';
import { PermissionCard } from './permission';
import { QuestionBlock } from './QuestionBlock';
import { StudyInChat } from '../study/StudyBlock';
import type { KbStudyPart } from '../study/api';
import type { KbWebSearchPart } from '../api/webSearch';
import { WebSearchCard } from './webSearch';
import { KnowledgeNotice, usesGeneralKnowledge } from './KnowledgeNotice';
import { TextOnlyDisclosure } from '../composer/visualFallback041/TextOnlyDisclosure';
import { NotFromSources } from '../searchRules/NotFromSources';
import { splitWindow, TimeWindowChip } from '../searchRules/TimeWindow';
import { QuestionActionsRow, QuestionEditor } from './QuestionActions';
import type { QuestionActions } from './QuestionActions';
import { CallChip, ThoughtLine, toolCall } from './ThoughtLine';
import { BbTurnControl, useBbWebSearchPhase, useBbWebSearchPrompts } from './bbCapabilities';
import { isMemoryPart } from '../me/api';
import type { KbMemoryPart } from '../../api/kb/types.gen';
import { MemoryChip } from '../me/MemoryChip';
import { AnswerBlock } from './blocks/AnswerBlock';
import { AnswerBlocks, composeBlocks } from './blocks/compose';
import { AnswerSelectScope } from './select/context';
import { DiagramFixProvider } from '../ui/markdown/Diagram';
import { useDiagramFix } from './diagramFix';
import { SelectionChip } from './select/SelectionChip';
import { WikiFixCard } from './select/WikiFixCard';
import { UnclearClearRow, useLastUnclearAnswer } from '../study/Unclear';
import { FileToolDialog } from '../ui/FileToolDialog';
import { ResultFile } from './ResultFile';
import { AnswerFrames } from './videoFrames041/AnswerFrames';
import { webSource } from '../cite/webSource';

/** A run of material citations (one claim), a web passage or a wiki page. */
export type InlineSlot =
  | { type: 'cites'; citations: Array<KbCitation> }
  | Extract<KbMessagePart, { type: 'page' | 'web_cite' }>;

type Block =
  | { kind: 'inline'; pieces: Array<string | number>; slots: Array<InlineSlot> }
  | { kind: 'tool'; part: Extract<KbMessagePart, { type: 'tool' }> }
  | { kind: 'connection'; part: Extract<KbMessagePart, { type: 'connection' }> }
  | { kind: 'files'; files: Array<Extract<KbMessagePart, { type: 'file' }>> }
  | { kind: 'permission'; part: KbPermissionPart }
  | { kind: 'question'; part: KbQuestionPart }
  | { kind: 'study'; part: KbStudyPart }
  | { kind: 'memory'; part: KbMemoryPart }
  | { kind: 'answer'; part: KbAnswerBlockPart }
  | { kind: 'fix'; part: KbWikiFixPart };

/**
 * Text/cite/page parts flow inline in one Markdown run; a connection is its own block. Citations
 * standing next to each other (only spaces between) are one claim's sources: one slot, so the
 * marks merge duplicates; the spaces before them go, so the number sits on the sentence.
 */
export function toBlocks(parts: ReadonlyArray<AnyMessagePart>, inlineTools = false): Array<Block> {
  const out: Array<Block> = [];
  const shownToolCalls = new Set<string>();
  let run: Extract<Block, { kind: 'inline' }> | null = null;
  let pendingSpace: string | null = null;
  const lastCites = () => {
    const last = run?.pieces.at(-1);
    const slot = typeof last === 'number' ? run?.slots[last] : undefined;
    return slot?.type === 'cites' ? slot : null;
  };
  const flushSpace = () => {
    if (pendingSpace !== null && run) { run.pieces.push(pendingSpace); }
    pendingSpace = null;
  };
  for (const part of parts) {
    if (part.type === 'tool') {
      if (!inlineTools || (part.call_id && shownToolCalls.has(part.call_id))) { continue; }
      if (part.call_id) { shownToolCalls.add(part.call_id); }
      flushSpace();
      run = null;
      out.push({ kind: 'tool', part });
      continue;
    }
    if (part.type === 'knowledge' || part.type === 'text_only') { continue; }
    if (part.type === 'web_search') {
      flushSpace();
      run = null;
      continue;
    }
    if (part.type === 'file') {
      flushSpace();
      run = null;
      const previous = out.at(-1);
      if (previous?.kind === 'files') { previous.files.push(part); }
      else { out.push({ kind: 'files', files: [part] }); }
      continue;
    }
    if (isMemoryPart(part)) {
      // N6 decision 7: an agent's edit of «Я» is its own compact line with Undo.
      flushSpace();
      run = null;
      out.push({ kind: 'memory', part });
      continue;
    }
    if (part.type === 'answer_block') {
      // P1: a ready-made answer block (kb/chat/blocks) is a block of its own.
      flushSpace();
      run = null;
      out.push({ kind: 'answer', part });
      continue;
    }
    if (part.type === 'wiki_fix') {
      // P2: «Fix in wiki» (kb/chat/select) is a block of its own.
      flushSpace();
      run = null;
      out.push({ kind: 'fix', part });
      continue;
    }
    if (part.type === 'connection' || part.type === 'permission' || part.type === 'question' || part.type === 'study') {
      // A connection, a permission request, an agent question (0.3.1 P) and a deck or test (S) are
      // blocks of their own.
      flushSpace();
      run = null;
      out.push(part.type === 'connection' ? { kind: 'connection', part } : part.type === 'permission' ? { kind: 'permission', part }
        : part.type === 'question' ? { kind: 'question', part } : { kind: 'study', part });
      continue;
    }
    if (!run) { run = { kind: 'inline', pieces: [], slots: [] }; out.push(run); }
    if (part.type === 'text') {
      if (!part.text.trim() && part.text.length > 0 && !part.text.includes('\n') && lastCites()) {
        pendingSpace = (pendingSpace ?? '') + part.text;
        continue;
      }
      flushSpace();
      run.pieces.push(part.text);
      continue;
    }
    if (part.type === 'cite') {
      const open = lastCites();
      if (open) { pendingSpace = null; open.citations.push(part.citation); continue; }
      flushSpace();
      const prev = run.pieces.at(-1);
      if (typeof prev === 'string') { run.pieces[run.pieces.length - 1] = prev.replace(/[ \t]+$/, ''); }
      run.pieces.push(run.slots.length);
      run.slots.push({ type: 'cites', citations: [part.citation] });
      continue;
    }
    flushSpace();
    run.pieces.push(run.slots.length);
    run.slots.push(part);
  }
  flushSpace();
  return out;
}

/** Every citation of an answer in reading order: the numbering of its sources. */
export function answerCitations(parts: Array<KbMessagePart>): Array<KbCitation> {
  return parts.flatMap((p) => {
    if (p.type === 'cite') { return [p.citation]; }
    if (p.type === 'connection') { return p.folders.map((f) => f.citation); }
    if (p.type === 'answer_block') { return p.sources.flatMap((s) => (s.type === 'cite' ? [s.citation] : [])); } // P1
    return [];
  });
}

/** Plain text of an answer for "Copy": the words, chips as their names. */
export function plainText(parts: Array<KbMessagePart>): string {
  return parts.map((p) => {
    if (p.type === 'text') { return p.text; }
    if (p.type === 'cite') { return p.citation.material_title ?? ''; }
    if (p.type === 'web_cite') {
      const source = webSource(p);
      return source ? `<${source.href}>` : '';
    }
    if (p.type === 'page') { return p.page.title; }
    if (p.type === 'connection') { return `\n${p.folders.map((f) => `${f.folder_name}: ${f.text}`).join('\n')}\n${p.inference}\n`; }
    if (p.type === 'answer_block') { return p.markdown ? `\n\n${p.markdown}\n\n` : ''; } // P1: the block's Markdown
    return '';
  }).join('').trim();
}

function Parts({ chatId, messageId, parts, state, inlineTools }: {
  chatId: string; messageId: string; parts: ReadonlyArray<AnyMessagePart>; state: KbMessage['state']; inlineTools: boolean;
}) {
  const open = useOpenDocument();
  const { ui } = useServices();
  return (
    <>
      {composeBlocks(toBlocks(parts, inlineTools)).map((b, i) => {
        if (b.kind === 'tool') {
          const itemId = b.part.call_id;
          return (
            <Fragment key={itemId ? `tool:${itemId}` : i}>
              {state === 'streaming' && <ul className="calls kb-bb-inline-calls" data-bb-tool-call={itemId ?? ''} aria-label="Work step">
                <CallChip messageId={messageId} call={toolCall(b.part, state, i)} />
              </ul>}
              {itemId && <BbTurnControl messageId={messageId} itemId={itemId} />}
            </Fragment>
          );
        }
        if (b.kind === 'files') {
          return <div key={b.files[0]?.id} className="rf53s">
            {b.files.map((file) => <ResultFile key={file.id} file={file} chatId={chatId} messageId={messageId} />)}
          </div>;
        }
        if (b.kind === 'answers') {
          const [first] = b.parts;
          return first ? <AnswerBlocks key={first.id} parts={b.parts} /> : null;
        } // P1 decision 2
        if (b.kind === 'connection') {
          const { folders, inference, page } = b.part;
          // A removed page marker also applies to its link in an older connection.
          const removed = page && parts.some((part) => part.type === 'page' && part.page.id === page.id && part.available === false);
          return <ConnectionBlock key={i} folders={folders} inference={inference} page={removed ? null : page} />;
        }
        if (b.kind === 'permission') {
          const partId = b.part.id;
          return (
            <PermissionCard key={partId} chatId={chatId} part={b.part} onOpen={(id) => open({ type: 'page', id })}
              onReview={() => ui.getState().openReview(chatId, partId)} />
          );
        }
        if (b.kind === 'question') { return <QuestionBlock key={b.part.id} chatId={chatId} part={b.part} />; }
        if (b.kind === 'study') { return <StudyInChat key={b.part.id} chatId={chatId} part={b.part} />; }
        if (b.kind === 'memory') { return <MemoryChip key={b.part.edit_id} part={b.part} />; }
        if (b.kind === 'answer') { return <AnswerBlock key={b.part.id} part={b.part} />; }
        if (b.kind === 'fix') { return <WikiFixCard key={b.part.id} chatId={chatId} part={b.part} />; }
        return <InlineMarkdown key={i} pieces={b.pieces} slot={(index, key) => {
          const part = b.slots[index];
          return part ? <InlinePart key={key} part={part} /> : null;
        }} />;
      })}
    </>
  );
}

function retryText(iso: string | null): string {
  if (!iso) { return ''; }
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) { return ''; }
  const today = new Date().toDateString() === t.toDateString();
  const time = t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return today ? ` The limit resets at ${time}.` : ` The limit resets on ${t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} at ${time}.`;
}

const FAILURE_TITLE = {
  limit: 'Answer interrupted: subscription limit',
  auth: 'Answer interrupted: signed out',
  incompatible: 'Answer interrupted: the agent needs an update',
  network: 'Answer interrupted: no connection',
  cancelled: 'Answer stopped',
  other: 'Answer interrupted',
};

export interface AnswerActions {
  onRegenerate?: () => void;
  onResume?: () => void;
  onBranch?: () => void;
  onRetry?: () => void;
  onSave: () => void;
  onCancelSave?: () => void;
  busy: string | null;
  /** Why Regenerate/Resume didn't start, shown by the buttons; `fix` is the way to fix the agent. */
  error?: string | null;
  fix?: ReactNode;
}

/** One assistant answer: parts, the interruption card, and the actions under it. */
export function AssistantMessage({ chatId, message, actions, frames = [], frameReadOnly = false, inlineTools = false }: {
  chatId: string; message: KbMessage; actions: AnswerActions; frames?: ReadonlyArray<KbAnswerFrame>;
  frameReadOnly?: boolean; inlineTools?: boolean;
}) {
  const [copied, setCopied] = useCopied();
  // Feedback motion (animated-icons spec): the ✓ draws itself after a copy, the arrow turns on Regenerate.
  const [copyPlay, replayCopy] = useIconPlay();
  const [regenPlay, replayRegen] = useIconPlay();
  const open = useOpenDocument();
  const bodyId = useId();
  const working = message.state === 'streaming';
  const bbSearch = useBbWebSearchPrompts(message.id);
  const bbSearchPhase = useBbWebSearchPhase(message.id);
  // An active BB interaction is anchored to its native tool, even while the step itself is folded.
  const inlineActivity = inlineTools && working;
  const empty = !message.parts.some((p) => p.type !== 'tool' && p.type !== 'knowledge' && p.type !== 'text_only');
  const savedPageId = message.saved_page_id;
  const shaping = actions.busy === 'save' && !savedPageId;
  const copyAnswer = async () => {
    const ok = await copyToClipboard(plainText(message.parts));
    setCopied(ok);
    if (ok) { replayCopy(); }
  };
  const textOnly = message.parts.some((p) => p.type === 'text_only');
  const waitingFor = useAgentUpdates((s) => (empty && working ? updateWait(s.view, message.engine, message.id) : null));
  const pendingSearch = message.parts.filter((part): part is KbWebSearchPart =>
    part.type === 'web_search' && part.status === 'pending');
  const proseStreaming = working && !bbSearch.length && !bbSearchPhase && message.parts.some((p) => p.type === 'text' && p.text.trim())
    && !message.parts.some((p) => (p.type === 'tool' && p.status === 'running')
      || (p.type === 'web_search' && (p.status === 'pending' || p.execution === 'running'))
      || ((p.type === 'permission' || p.type === 'question') && p.status === 'pending'));
  const interrupted = message.state === 'interrupted' || message.state === 'failed';
  const sources = useMemo(() => indexSources(answerCitations(message.parts)), [message.parts]);
  // N7-5: «Looking at 2024–2026» on the first line becomes a chip whose menu changes the window.
  const timed = useMemo(() => inlineTools && message.parts.find((part) => part.type === 'text' || part.type === 'tool')?.type === 'tool'
    ? { window: null, parts: message.parts } : splitWindow(message.parts), [inlineTools, message.parts]);
  // D-12: a diagram of this answer that can't be drawn asks this chat's agent for a fix (diagramFix.ts).
  const fixDiagram = useDiagramFix(message.id);
  const lastUnclear = useLastUnclearAnswer(chatId);
  const refusal = hermesPolicyRefusal(message);
  if (refusal) {
    return (
      <div className="msg msg--asst kb-msg--assistant" data-state={message.state} data-message-id={message.id}>
        <p className="kb-msg__note">{refusal.message || HERMES_POLICY_UNAVAILABLE_TEXT}</p>
      </div>
    );
  }
  return (
    <article className="msg msg--asst kb-msg--assistant" data-state={message.state} data-message-id={message.id} aria-label="Answer">
      <ThoughtLine message={message} inlineTools={inlineActivity}
        inlineActivityId={inlineActivity ? bodyId : undefined}
        externalDecision={bbSearch.length > 0}
        cited={sources.list.filter((source) => source.quotes.some((cite) => cite.available)).length}
        head={waitingFor ?? bbSearchPhase}
        pendingSearch={<AnimatePresence>
          {pendingSearch.map((part) => <WebSearchCard key={part.id} chatId={chatId} part={part} working={working} />)}
          {bbSearch}
        </AnimatePresence>}
        renderSearch={(part) => <WebSearchCard chatId={chatId} part={part} working={working} inTrace />} />
      {textOnly && <TextOnlyDisclosure visible />}
      <div id={bodyId} className={`kb-msg__body kb-md${proseStreaming ? ' is-streaming' : ''}`}
        {...quoteAttrs({ source: 'chat', id: chatId, message_id: message.id })}>
        <SourcesProvider index={sources}>
          <AnswerSelectScope messageId={message.id}>
            <DiagramFixProvider value={fixDiagram}>
              {timed.window && <TimeWindowChip window={timed.window} disabled={message.state === 'streaming'} />}
              <Parts chatId={chatId} messageId={message.id} parts={timed.parts} state={message.state} inlineTools={inlineTools} />
              {inlineTools && <BbTurnControl messageId={message.id} />}
            </DiagramFixProvider>
          </AnswerSelectScope>
        </SourcesProvider>
      </div>
      <ChatSources index={sources} />
      {usesGeneralKnowledge(message.parts) && <KnowledgeNotice />}
      {message.state === 'done' && <AnswerFrames chatId={chatId} frames={frames} readOnly={frameReadOnly} />}
      <NotFromSources chatId={chatId} message={message} />
      {/* P3-b: «Clear now» under the chat's last answer that read the «Unclear» marks. */}
      {message.state === 'done' && lastUnclear === message.id && <UnclearClearRow chatId={chatId} />}
      {interrupted && message.failure && (
        <div className="kb-interrupt" role="alert">
          <Icon name="clock" size={16} className="kb-interrupt__icon" />
          <div className="kb-interrupt__text">
            <b>{FAILURE_TITLE[message.failure.kind] ?? FAILURE_TITLE.other}</b>
            <p>{message.failure.message}{message.failure.kind === 'limit' ? retryText(message.failure.retry_at) : ''} The answer starts over; your question is kept.</p>
          </div>
          {actions.onResume && <Button size="sm" variant="fill" icon="retry" busy={actions.busy === 'resume'} onClick={actions.onResume}>Resume</Button>}
        </div>
      )}
      {actions.error && (
        <p className="kb-inline-error kb-inline-error--flat kb-msg__error" role="alert">{actions.error}{actions.fix && <> {actions.fix}</>}</p>
      )}
      {message.state === 'cancelled' && <p className="kb-msg__note">Stopped — the answer above is partial.</p>}
      {(message.state === 'done' || message.state === 'cancelled') && (
        <div className="msg__row" role="group" aria-label="Answer actions">
          <IconButton icon={copied ? 'check' : 'copy'} iconPlay={copyPlay} label={copied ? 'Copied' : 'Copy answer'} size="sm"
            onClick={() => { void copyAnswer(); }} />
          {actions.onRegenerate && <IconButton icon="retry" iconPlay={regenPlay} label="Retry" size="sm" disabled={!!actions.busy}
            onClick={() => { replayRegen(); actions.onRegenerate?.(); }} />}
          {actions.onBranch && <IconButton icon="branch" label="Branch from here" size="sm" disabled={!!actions.busy} onClick={actions.onBranch} />}
          {actions.onRetry && <IconButton icon="retry" label="Retry this message" size="sm" disabled={!!actions.busy} onClick={actions.onRetry} />}
          {shaping && <Button size="sm" variant="quiet" busy disabled>Shaping for wiki…</Button>}
          {savedPageId ? (
            <IconButton icon="check" label="Saved to wiki — open" size="sm"
              onClick={() => open({ type: 'page', id: savedPageId })} />
          ) : shaping && actions.onCancelSave ? (
            <IconButton icon="stop" size="sm" label="Cancel wiki shaping" onClick={actions.onCancelSave} />
          ) : (
            <IconButton icon="saveWiki" label="Save to wiki" size="sm" disabled={!!actions.busy || message.state !== 'done'} onClick={actions.onSave} />
          )}
        </div>
      )}
    </article>
  );
}

/** What the user typed: the stored input, or (older messages) the text of its parts. */
export function questionInput(message: KbMessage): KbMessageInput {
  return message.input ?? {
    text: message.parts.map((p) => (p.type === 'text' ? p.text : '')).join(''), mentions: [], quotes: [], attachments: [],
  };
}

/**
 * The question as typed: mentions and quotes stay tokens (decision 23). With `actions`: Copy · Edit ·
 * Resend under it (2026-10-21); Edit turns the bubble into a field in place.
 */
export function UserMessage({ message, actions }: { message: KbMessage; actions?: QuestionActions }) {
  const open = useOpenDocument();
  const materials = useLibrary((s) => s.materials);
  const input = questionInput(message);
  const [allFiles, setAllFiles] = useState(false);
  const [editing, setEditing] = useState(false);
  const articleRef = useRef<HTMLElement | null>(null);
  const refocus = useRef(false);
  // Cancel: the focus goes back to Edit, where the user started.
  useEffect(() => {
    if (editing || !refocus.current) { return; }
    refocus.current = false;
    articleRef.current?.querySelector<HTMLElement>('[aria-label="Edit question"]')?.focus();
  }, [editing]);
  const close = () => { refocus.current = true; setEditing(false); };
  return (
    <article className={`msg msg--user kb-msg--user${editing ? ' is-editing' : ''}`} aria-label="Your question" ref={articleRef} data-message-id={message.id}>
      {input.selection?.kind === 'text'
        ? <span className="kb-selchip" title={input.selection.text}>{input.selection.text.slice(0, 80)}</span>
        : input.selection && <SelectionChip selection={input.selection} />}
      {editing && actions ? (
        <QuestionEditor input={input} onCancel={close} onSend={async (next) => {
          const failed = await actions.onEdit(next);
          if (!failed) { close(); }
          return failed;
        }} />
      ) : (
        <div className="q">{renderInput(input)}</div>
      )}
      {input.attachments.length > 0 && (
        <div className="kb-msg__attach" aria-label="Attachments">{input.attachments.slice(0, 2).map((id, index) => (
          <Button key={id} size="sm" variant="quiet" icon="attach"
            onClick={() => open({ type: 'material', id })}>{materials.find((item) => item.id === id)?.title ?? `Attachment ${index + 1}`}</Button>
        ))}
          {input.attachments.length > 2 && <Button size="sm" variant="quiet" aria-label={'Show all ' + input.attachments.length + ' attachments'}
            onClick={() => setAllFiles(true)}>+{input.attachments.length - 2}</Button>}
          {allFiles && <FileToolDialog title="Attached files" close={() => setAllFiles(false)}>
            <ul className="kb-source-list">{input.attachments.map((id, index) => <li key={id}>
              <Button variant="quiet" icon="attach" onClick={() => { setAllFiles(false); open({ type: 'material', id }); }}>
                {materials.find(material => material.id === id)?.title ?? 'Attachment ' + (index + 1)}
              </Button></li>)}</ul>
          </FileToolDialog>}
        </div>
      )}
      {actions && !editing && <QuestionActionsRow text={input.text} actions={actions} onEdit={() => setEditing(true)} />}
      {actions?.error && !editing && <p className="kb-inline-error kb-inline-error--flat kb-msg__error" role="alert">{actions.error}</p>}
    </article>
  );
}

export function renderInput(input: KbMessageInput): ReactNode {
  return inputPieces(input).map((piece, i) => {
    if (typeof piece === 'string') { return splitLinks(piece).map((run, j) => typeof run === 'string' ? run : (
      <a key={`link-${i}-${j}`} className="kb-prose-link" href={run.url} title={run.url} target="_blank"
        rel="noopener noreferrer" data-platform={platform(new URL(run.url))}>{run.label}</a>
    )); }
    if (piece.kind === 'mention') {
      const { ref } = piece;
      return <span key={`m${i}`} className="kb-token kb-token--mention" data-icon={ref.type === 'chat' ? 'chat' : ref.type === 'material' ? 'material' : 'page'}>{ref.title}</span>;
    }
    return <span key={`q${i}`} className="kb-token kb-token--quote" data-icon="quote" title={piece.quote.text}>{quoteLabel(piece.quote.text)}</span>;
  });
}

/** The backend's compaction notice (`chats/live.py` COMPACTED_NOTE, N6-CONTRACT §6). */
export const COMPACTED_NOTE = 'History compressed';

/** "Switched to Claude Code" and similar records in the conversation; "Study" from a deck page (S12). */
export function SystemMessage({ chatId, message }: { chatId: string; message: KbMessage }) {
  const studies = message.parts.filter((p): p is KbStudyPart => p.type === 'study');
  if (studies.length) {
    return (
      <article className="kb-msg kb-msg--study" aria-label="Study">
        {studies.map((p) => <StudyInChat key={p.id} chatId={chatId} part={p} />)}
      </article>
    );
  }
  const text = message.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
  if (text === COMPACTED_NOTE) {
    // N6 decision 13: the agent compacted its session — a thin divider line across the chat.
    return (
      <div className="kb-msg kb-msg--divider" role="separator" aria-label={text}>
        <span>{text}</span>
      </div>
    );
  }
  return (
    <p className="kb-msg kb-msg--system" role="note">
      {message.engine && <EngineBadge engine={message.engine} size={16} />}
      <span>{text}</span>
    </p>
  );
}

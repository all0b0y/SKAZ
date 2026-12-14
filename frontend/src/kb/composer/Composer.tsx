import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ClipboardEvent, KeyboardEvent } from 'react';
import { EditLink } from './EditLink';
import { draftLink } from './inlineLinks';
import { useMentionDrop } from './MentionDrop';
import type { KbMessageInput, KbOpenContext, KbQuote, KbRef, KbVisualPreflightResponse } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { Icon, IconButton, useIconPlay } from '../ui';
import { Tooltip } from '../ui/Tooltip';
import { agentOf, startingChoice } from '../state/agents';
import { disabledModelProvider, disabledModelReason } from '../state/modelAvailability';
import { backgroundActivity, isLocal, latestStreamingAnswer } from '../state/chats';
import type { AgentChoice, ChatsData } from '../state/chats';
import { partsOf } from '../api/permissions';
import { useAgents, useChats, useComposerBus, useLibrary, useRecording, useServices, useSettings, useUi } from '../state/context';
import { transition } from '../paper/transition';
import { Animals } from '../home/Animals';
import { AgentPlanSheet } from './AgentPlanSheet';
import { PaperIcon } from '../paper/Icon';
import { AgentPicker } from './AgentPicker';
import { ChatSearchButton, useComposerFocus } from '../searchRules/ChatSearchPanel';
import { addMaterial, attachmentKey, isSpeechFile } from './Attach';
import { DICTATION_MAX_S, startCapture } from './dictation';
import type { Capture } from './dictation';
import { clearEditor, insertText, insertToken, isEmpty, markGone, pasteLink, isTextNode, mentionAtCaret, serialize } from './editor';
import { HomeQuestions, HomeSheet } from '../home/HomeSheet';
import type { MentionMatch } from './editor';
import { inScope, MentionPopup, scopes, useMentions } from './MentionPopup';
import type { MentionOption, MentionScope } from './MentionPopup';
import { isLongPaste, PastedCard, pastedName } from './PastedText';
import { QuickQuestions } from './QuickQuestions';
import { openTarget } from '../state/document';
import { extensionOf } from '../materials/addItems';
import { ingestWhenReady } from '../materials/ingestWhenReady';
import { MessageQueue } from '../chat/MessageQueue';
import { AddToMessage } from './AddToMessage';
import { ChatSkills, useChatSkills } from '../chat/ChatSkills';
import { ContextMeter } from '../chat/ContextMeter';
import { AgentFix } from '../chat/AgentFix';
import { useOpenStudy } from '../study/useStudy';
import { StudyContextChip } from '../study/StudyBlock';
import { useSelection, useSelectionStore } from '../chat/select/context';
import { QUICK_TEXT } from '../chat/select/SelectionBar';
import type { QuickAsk } from '../chat/select/SelectionBar';
import { SelectionPanel } from '../chat/select/WhereFrom';
import { AttachmentDraftStrip } from './attachmentDrafts041/AttachmentDraftStrip';
import { attachmentSendBlocker, canAddAttachmentToWiki, NEW_CHAT_DRAFT, useAttachmentDraft } from './attachmentDrafts041/draft';
import type { DraftAttachment, DraftFile } from './attachmentDrafts041/draft';
import { nativeAttachmentIntake, prepareDraftSelection, prepareSpeechFile } from './attachmentDrafts041/nativeIntake';
import { VisualFallbackCard } from './visualFallback041/VisualFallbackCard';
import { clearDraftFallback, createFallbackSeam, getDraftFallback, resolveComposerSubmitGate, setDraftFallback } from './visualFallback041/state';
import type { DraftFallbackMap } from './visualFallback041/state';
import type {
  UnsupportedVisualReason,
  VisualCapabilityDecision,
  VisualSourceKind,
  VisualSourceLocator,
} from './visualFallback041/types';

const DISPLAY_PREFLIGHT_DELAY_MS = 300;

function isElement(target: EventTarget | null): target is Element {
  return target !== null && Object.prototype.isPrototypeOf.call(Element.prototype, target);
}

function isReadyAttachment(draft: DraftAttachment): draft is DraftAttachment & { materialId: string } {
  return draft.state === 'ready' && Boolean(draft.materialId);
}

function hasUnsavedText(draft: DraftAttachment): draft is DraftAttachment & { text: string } {
  return draft.text !== undefined && !draft.materialId;
}

const visualReasons = new Set<UnsupportedVisualReason>([
  'source_not_permitted', 'source_mismatch', 'local_video_no_frames', 'adapter_no_image_transport',
  'model_no_image_input', 'model_capability_unverified', 'model_not_selected', 'payload_too_large',
  'invalid_media_type', 'empty_payload', 'missing_payload',
]);
const reasonCodes: ReadonlySet<string> = visualReasons;
const isVisualReason = (value: string | null): value is UnsupportedVisualReason => value !== null && reasonCodes.has(value);
const isVisualSource = (value: string | undefined): value is VisualSourceKind =>
  value === 'image' || value === 'pdf' || value === 'video_link' || value === 'local_video';

function seamFromPreflight(res: KbVisualPreflightResponse) {
  const reasonCode = isVisualReason(res.reason_code) ? res.reason_code : undefined;
  const source = res.locator?.source_kind;
  const decision: VisualCapabilityDecision = {
    engine: res.engine,
    modelId: res.model_id,
    state: res.state,
    supported: res.supported,
    transportSupportsImage: res.reason_code !== 'adapter_no_image_transport',
    modelSupportsImage: res.supported ? true : res.reason_code === 'model_no_image_input' ? false : null,
    reasonCode,
    reason: res.detail,
  };
  const locator: VisualSourceLocator = {
    materialId: res.locator?.material_id ?? 'attachment',
    sourceKind: isVisualSource(source) ? source : 'image',
    page: res.locator?.page ?? null,
    timestampMs: res.locator?.timestamp_ms ?? null,
    label: res.locator?.label ?? 'Attachment',
  };
  const seam = createFallbackSeam({
    decision,
    locator,
    textOnlyAvailable: res.text_only_available,
    compatibleModels: res.compatible_models.map((m) => ({
      engine: m.engine,
      modelId: m.model_id,
      label: m.label,
      provider: m.provider,
    })),
    reasonCode,
    customTitle: res.title,
    customDetail: res.detail,
  });
  return { seam, locator };
}

type Dictation = { phase: 'idle' } | { phase: 'recording' } | { phase: 'transcribing' };
type SubmittedDraft = { nodes: Array<Node>; detachedAttachments: ReadonlyArray<DraftAttachment> | null };

function chosenAgent(chat: AgentChoice | null, draft: AgentChoice | null, agents: Parameters<typeof startingChoice>[0] | null) {
  if (chat) { return { engine: chat.engine, model: chat.model, effort: chat.effort }; }
  return draft ?? (agents ? startingChoice(agents, agents.default) : null);
}

const chatChoice = (state: ChatsData, chatId: string | null) => {
  if (!chatId) { return null; }
  const open = state.chats[chatId];
  if (open?.bbSource === 'adoptable') { return open.bbAdoptionChoice ?? open.chat; }
  return state.list.find((c) => c.id === chatId) ?? open?.chat ?? null;
};

function sameChoice(left: AgentChoice | null, right: AgentChoice | null): boolean {
  return left?.engine === right?.engine && left?.model === right?.model && left?.effort === right?.effort;
}

/** What the composer offers for a chat: its own agent, or the draft/default one for a new chat. */
export function useAgentChoice(chatId: string | null): AgentChoice | null {
  const chat = useChats((s) => chatChoice(s, chatId));
  const draft = useChats((s) => s.draftAgent);
  const agents = useAgents((s) => s.agents);
  return useMemo(() => chosenAgent(chat, draft, agents), [chat, draft, agents]);
}

/**
 * Message field (v3/v4/v21/v39): text with @-mention and quote tokens, "+" attachments, agent +
 * model + effort, dictation, send/stop. Height grows like text up to five lines, then scrolls.
 */
export function Composer({ chatId, placeholder, active: paneActive = true, handleImagePaste, onLatest, onBranch }: {
  onLatest?: () => void;
  onBranch?: () => void;
  chatId: string | null;
  placeholder?: string;
  active?: boolean;
  handleImagePaste?: (event: ClipboardEvent<HTMLDivElement>) => boolean;
}) {
  const services = useServices();
  const { bridge, client, chats } = services;
  const editorRef = useRef<HTMLDivElement | null>(null);
  const [editingLink, setEditingLink] = useState<HTMLButtonElement | null>(null);
  const listId = useId();
  const [empty, setEmpty] = useState(true);
  const [mention, setMention] = useState<MentionMatch | null>(null);
  const [active, setActive] = useState(0);

  const [stopPlay, replayStop] = useIconPlay();
  const [dictation, setDictation] = useState<Dictation>({ phase: 'idle' });
  const [hover, setHover] = useState<{ text: string; left: number; top: number } | null>(null);
  const [fallbacksByDraft, setFallbacksByDraft] = useState<DraftFallbackMap>({});
  const [pickerOpenSeq, setPickerOpenSeq] = useState(0);
  const chooseModelRef = useRef<HTMLButtonElement | null>(null);
  const [draftSnapshot, setDraftSnapshot] = useState<{ text: string; mentions: Array<KbRef>; quotes: Array<KbQuote> }>({
    text: '',
    mentions: [],
    quotes: [],
  });
  const captureRef = useRef<Capture | null>(null);
  const { drafts, attachmentDrafts } = services.composer.getState();
  const draftState = attachmentDrafts.getState;
  const draftGroup = useChats((state) => chatId === null ? state.draftGroup : null);
  const key = chatId ?? (draftGroup ? `${NEW_CHAT_DRAFT}:folder:${draftGroup.id}` : NEW_CHAT_DRAFT);
  const { attachments, sendPhase, error, policyRefused } = useAttachmentDraft(attachmentDrafts, key);
  const posting = sendPhase === 'posting';
  const sending = sendPhase !== 'idle';
  const draftKey = useRef<string | null>(null);
  const choosingFiles = useRef(new Set<string>());
  const changingAgent = useRef(new Set<string>());
  const activation = useRef<object | null>(null);
  useLayoutEffect(() => {
    activation.current = paneActive ? {} : null;
    return () => { activation.current = null; };
  }, [key, paneActive]);
  const stillSelected = (state: ChatsData) => state.currentId === chatId && !state.allTabsClosed
    && (chatId !== null || state.draftGroup?.id === draftGroup?.id);
  const canChangeDraft = () => paneActive && draftKey.current === key
    && stillSelected(chats.getState()) && draftState().getDraft(key).sendPhase !== 'posting';
  const setError = (message: string | null) => draftState().setError(key, message);
  const setAttachments = (change: (items: ReadonlyArray<DraftAttachment>) => ReadonlyArray<DraftAttachment>) =>
    draftState().update(key, change);
  /** The card of the paste just made: ⌘Z right after it puts the text into the field instead. */
  const lastPaste = useRef<string | null>(null);

  const entry = useChats((s) => chatId ? s.chats[chatId] : undefined);
  const open = entry?.chat ?? null;
  const background = backgroundActivity(entry);
  const streaming = background ? null : latestStreamingAnswer(open);
  const nativeThread = entry?.bbSource === 'bb';
  const answering = nativeThread ? open?.state === 'answering' : background ? background.state === 'answering' : !!streaming;
  // An agent question waits (Q-A2): the field stays free — a message of your own answers it instead.
  const questionWaits = !!streaming && partsOf(streaming).some((p) => p.type === 'question' && p.status === 'pending');
  const queueWhileWorking = answering && !questionWaits;
  const blocked = !nativeThread && answering && !questionWaits;
  const choice = useAgentChoice(chatId);
  const agents = useAgents((s) => s.agents);
  const folders = useLibrary((s) => s.folders);
  const goneIds = useLibrary((s) => s.gone);
  const gone = useMemo(() => new Set(goneIds), [goneIds]);
  const wiki = useSettings((s) => s.wiki.value);
  const speech = useSettings((s) => s.speech.value);
  const doc = useUi(openTarget);
  const focusTick = useComposerBus((s) => s.focusTick);
  const queued = useComposerBus((s) => s.queue.length);
  const [scope, setScope] = useState<MentionScope>('All');
  const suggestions = useMentions(mention ? mention.query : null);
  const mentions = { ...suggestions, options: useMemo(() => suggestions.options.filter((item) => inScope(item, scope)),
    [suggestions.options, scope]) };
  const selectScope = (value: MentionScope) => { setScope(value); setActive(0); editorRef.current?.focus(); };
  const recPhase = useRecording((s) => s.phase);
  const recId = useRecording((s) => s.materialId);
  const recTitle = useRecording((s) => s.title);
  // P2: items picked in an answer (chat/select): the field asks about them.
  const { selection, clear: clearSelection } = useSelection();
  const pins = useRef(new WeakMap<HTMLElement, { source: HTMLButtonElement | null }>());
  const [pinned, setPinned] = useState<HTMLElement | null>(null);
  const selectionStore = useSelectionStore();

  const agent = choice ? agentOf(agents, choice.engine) : undefined;
  // Bug 5: "as set in the agent" (no model) still offers effort — the levels of the model that answers.
  const providerBlock = disabledModelReason(agent, choice?.model);
  const agentReady = agent?.state === 'ready';
  const unavailable = `${agent?.name ?? 'The agent'} can’t answer now${agent?.reason ? `: ${agent.reason}` : '.'}`;
  /** The error is the agent's (not installed, signed out…): it comes with the way to fix it (QA D6). */
  const agentError = error === unavailable;

  const refresh = useCallback(() => {
    const root = editorRef.current;
    if (!root) { return; }
    setEmpty(isEmpty(root));
    const serialized = serialize(root);
    setPinned(Array.from(root.querySelectorAll<HTMLElement>('.kb-token--quote')).find((el) => pins.current.has(el)) ?? null);
    setDraftSnapshot({ text: serialized.text, mentions: serialized.mentions, quotes: serialized.quotes });
    const m = mentionAtCaret(root);
    setMention(m);
    if (!m) { setScope('All'); }
    setActive((current) => m ? current : 0);
  }, []);

  useEffect(() => {
    if (focusTick) { editorRef.current?.focus({ preventScroll: true }); }
  }, [focusTick]);

  useLayoutEffect(() => {
    const root = editorRef.current;
    if (!root) { return; }
    setEditingLink(null);
    draftKey.current = key;
    lastPaste.current = null;
    root.replaceChildren(...(drafts.get(key) ?? []));
    drafts.delete(key);
    refresh();
    return () => {
      if (!isEmpty(root)) { drafts.set(key, Array.from(root.childNodes)); }
      clearEditor(root);
      draftKey.current = null;
    };
  }, [key, refresh, drafts]);

  const clearPin = () => {
    if (!pinned || !editorRef.current?.contains(pinned)) { return; }
    const space = pinned.nextSibling;
    if (space && isTextNode(space) && space.data.startsWith('\u00a0')) { space.deleteData(0, 1); }
    pinned.remove();
    editorRef.current.focus();
    refresh();
  };

  // Items handed over from elsewhere (selection toolbar, decisions). After the chat switch above, so
  // a hand-off that opens another chat lands in that chat's field (QA D2).
  useEffect(() => {
    if (!queued || !paneActive) { return; }
    const root = editorRef.current;
    if (!root) { return; }
    const items = services.composer.getState().take();
    for (const item of items) {
      if (item.kind === 'quote') {
        const token = insertToken(root, { kind: 'quote', quote: item.quote });
        if (item.pin) { pins.current.set(token, item.pin); }
      }
      else if (item.kind === 'mention') { insertToken(root, { kind: 'mention', ref: item.ref }); }
      else if (item.kind === 'selection') { selectionStore?.getState().set(item.selection); } // P3-c: the chip
      else { insertText(root, item.text); }
    }
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queued, key, paneActive]);


  // A material deleted while it is referenced here (QA B8): its token is marked and its
  // attachment says so; neither can be sent.
  useEffect(() => {
    if (editorRef.current) { markGone(editorRef.current, gone); }
    draftState().update(key, (list) => (list.some((a) => a.materialId && gone.has(a.materialId) && a.state !== 'failed')
      ? list.map((a) => (a.materialId && gone.has(a.materialId) ? { ...a, state: 'failed', error: 'This material was deleted.' } : a))
      : list));
  }, [gone, key, draftState]);

  useEffect(() => () => captureRef.current?.cancel(), []);

  const pickMention = (option: MentionOption) => {
    const root = editorRef.current;
    if (!root || !canChangeDraft()) { return; }
    insertToken(root, { kind: 'mention', ref: option.ref }, mention);
    setMention(null);
    setScope('All');
    setActive(0);
    refresh();
    root.focus();
  };

  const inboxId = folders.find((f) => f.system)?.id ?? null;
  // QA B7: a material made from an attachment is in Inbox at once — the Materials panel shows it.
  const materialSaved = () => { void services.library.getState().loadContent(); };
  const saveMaterial = (source: 'file' | 'text', value: string, folderId: string) =>
    addMaterial(client, source, value, folderId).then((added) => {
      materialSaved();
      return added;
    });

  const chooseFiles = async (replaceKey?: string, stage?: (files: Array<DraftFile>) => void) => {
    if (!canChangeDraft() || choosingFiles.current.has(key)) { return; }
    choosingFiles.current.add(key);
    let files: Array<DraftFile>;
    try {
      const native = bridge.nativeIntake;
      if (native) {
        const { accepted, rejected } = await native.chooseMaterialFiles();
        files = [
          ...accepted.map((selection) => ({
            name: selection.name,
            load: () => prepareDraftSelection(native, inboxId, selection, materialSaved),
          })),
          ...rejected.map(({ name, reason }) => ({
            name,
            load: async () => { throw new Error(reason); },
          })),
        ];
      } else {
        const chosen = await bridge.chooseMaterialFiles?.() ?? [];
        files = chosen.map(({ name, path }) => ({
          name,
          load: () => prepareSpeechFile(name, extensionOf(path), async () => {
            if (!inboxId) { throw new Error('Connect the library first.'); }
            return saveMaterial('file', path, inboxId);
          }),
        }));
      }
    } catch (error_) {
      setError(errorText(error_));
      return;
    } finally {
      choosingFiles.current.delete(key);
    }
    if (stage) { stage(files); return; }
    await draftState().addFiles(key, files, wiki?.auto_add_files_links ?? true, replaceKey);
  };

  const study = useOpenStudy(chatId);
  const openContext = useCallback((): KbOpenContext => {
    const context: KbOpenContext = {};
    if (doc?.type === 'page') { context.open_page_id = doc.id; }
    else if (doc) { context.open_material_id = doc.id; }
    if (study) { context.open_study_id = study.id; }
    return context;
  }, [doc, study]);

  const readyAttachmentIds = useMemo(
    () => attachments.filter(isReadyAttachment).map((a) => a.materialId),
    [attachments],
  );
  const readyAttachmentKeys = useMemo(
    () => attachments.filter(isReadyAttachment).map((a) => a.key),
    [attachments],
  );
  const openMaterialId = doc?.type === 'material' ? doc.id : null;
  const hasVisualCandidate = readyAttachmentIds.length > 0
    || draftSnapshot.mentions.some((m) => m.type === 'material')
    || openMaterialId !== null;
  const context = openContext();
  const latestContext = useRef(openContext);
  useLayoutEffect(() => { latestContext.current = openContext; }, [openContext]);
  const admissionKey = (text: string, value: typeof draftSnapshot, ids: ReadonlyArray<string>, keys: ReadonlyArray<string>) =>
    JSON.stringify([choice?.engine, choice?.model, text, value.mentions, value.quotes, ids, keys, context]);
  const displayedKey = admissionKey(draftSnapshot.text, draftSnapshot, readyAttachmentIds, readyAttachmentKeys);
  const cachedFallback = getDraftFallback(fallbacksByDraft, key);
  const activeFallback = cachedFallback?.requestKey === displayedKey ? cachedFallback : null;
  const noVisualPreflight = !hasVisualCandidate || !choice || !!providerBlock;
  if (!sending && paneActive && noVisualPreflight && cachedFallback) {
    setFallbacksByDraft((previous) => clearDraftFallback(previous, key));
  }

  useEffect(() => {
    if (sending || !paneActive) { return; }
    if (!hasVisualCandidate || !choice || providerBlock) { return; }
    let cancelled = false;
    // Display can wait for a typing pause. Submit checks its own snapshot immediately.
    const timer = window.setTimeout(() => {
      if (draftState().getDraft(key).sendPhase !== 'idle') { return; }
      void client.call('POST /kb/chats/visual-preflight', {
        body: {
          chat_id: chatId,
          engine: choice.engine,
          model: choice.model,
          text: draftSnapshot.text,
          mentions: draftSnapshot.mentions,
          quotes: draftSnapshot.quotes,
          attachments: readyAttachmentIds,
          context: openContext(),
        },
      }).then((res) => {
        if (cancelled) { return; }
        if (!res.requires_visual || res.supported) {
          setFallbacksByDraft((prev) => {
            const refusal = prev[key];
            // Discovery can still succeed after the renderer failed on this exact draft.
            return res.requires_visual && refusal?.fromSend && refusal.requestKey === displayedKey
              ? prev : clearDraftFallback(prev, key);
          });
          return;
        }
        const { seam, locator } = seamFromPreflight(res);
        setFallbacksByDraft((prev) => setDraftFallback(prev, key, {
          seam,
          draftText: draftSnapshot.text,
          attachmentKeys: readyAttachmentKeys,
          locator,
          requestKey: displayedKey,
        }));
      }).catch(() => {
        // Send revalidates visual requests on the server.
      });
    }, DISPLAY_PREFLIGHT_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    paneActive,
    sending,
    hasVisualCandidate,
    providerBlock,
    key,
    chatId,
    choice,
    draftState,
    draftSnapshot,
    readyAttachmentIds,
    readyAttachmentKeys,
    openContext,
    displayedKey,
    client,
  ]);

  const chooseAgent = async (next: AgentChoice) => {
    if (changingAgent.current.has(key) || sameChoice(choice, next)) { return; }
    changingAgent.current.add(key);
    if (paneActive && draftKey.current === key) { activation.current = {}; }
    setError(null);
    try {
      const result = await chats.getState().setAgent(chatId, next);
      if (!result.ok) { setError(result.error); }
      else { services.agents.getState().noteLastChoice(next.engine, next.model, next.effort); }
    } finally {
      changingAgent.current.delete(key);
    }
  };

  // Quick questions while recording: the recording goes along as an attached material, so the agent
  // reads its transcribed fragments only — never the words still being recognised.
  const blocker = attachmentSendBlocker(attachments);
  const quickReason = blocker ?? providerBlock ?? (!agentReady ? unavailable : blocked ? 'The agent is still answering' : null);
  const askQuick = async (text: string) => {
    const draft = draftState().getDraft(key);
    if (!recId || !canChangeDraft() || draft.sendPhase !== 'idle' || choosingFiles.current.has(key)
      || attachmentSendBlocker(draft.attachments) || quickReason) { return; }
    draftState().setPosting(key, true);
    setError(null);
    let owner = key;
    try {
      const recordingChatId = bridge.bbChat && open?.recording_material_id !== recId ? null : chatId;
      const context: KbOpenContext = bridge.bbChat ? { open_material_id: recId } : openContext();
      const result = await chats.getState().send({ text, mentions: [], quotes: [], attachments: [recId] }, context, {
        draftChatId: recordingChatId, recordingMaterialId: recId, initialAgent: choice,
        launch: (update) => transition(update, 'launch'),
        onDraftChatCreated: (id) => {
          // The preset is a separate question; don't move unsubmitted text or files with it.
          draftState().setPosting(id, true);
          draftState().setPosting(key, false);
          owner = id;
        },
        onAwaitingOutcome: () => draftState().awaitOutcome(owner),
      });
      if (!result.ok) { draftState().setError(owner, result.error, result.policyRefused); }
    } finally {
      draftState().setPosting(owner, false);
    }
  };
  const prefillQuick = (text: string) => {
    const root = editorRef.current;
    if (!root || !recId || !paneActive || sending || quickReason) { return; }
    if (!attachments.some((a) => a.materialId === recId)) {
      setAttachments((list) => [...list, {
        key: attachmentKey(), name: recTitle ?? 'Recording', source: 'existing', state: 'ready',
        materialId: recId, materialReady: true, error: null, inWiki: wiki?.auto_add_files_links ?? true,
      }]);
    }
    root.focus({ preventScroll: true });
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(root);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    lastPaste.current = null;
    insertText(root, text);
    refresh();
  };

  /** `quick`: a quick ask of the selection bar (P2) — its words, then what was typed, if anything. */
  const currentChoice = (state: ChatsData) =>
    chosenAgent(chatChoice(state, chatId), state.draftAgent, services.agents.getState().agents);

  const submit = async (quick?: QuickAsk, opts?: { textOnly?: boolean }) => {
    const textOnly = Boolean(opts?.textOnly);
    const root = editorRef.current;
    const admittedFrom = activation.current;
    const initial = draftState().getDraft(key);
    if (!root || !admittedFrom || !canChangeDraft() || initial.sendPhase !== 'idle' || choosingFiles.current.has(key)
      || changingAgent.current.has(key) || attachmentSendBlocker(initial.attachments)) { return; }
    const value = serialize(root);
    const text = quick ? (value.text.trim() ? `${QUICK_TEXT[quick]}: ${value.text.trim()}` : QUICK_TEXT[quick]) : value.text;
    const unsaved = initial.attachments.filter(hasUnsavedText);
    const initialReady = initial.attachments.filter(isReadyAttachment);
    if (!text.trim() && !value.mentions.length && !value.quotes.length && !unsaved.length && !initialReady.length) { return; }
    const deleted = [...markGone(root, gone), ...initial.attachments.filter((a) => a.materialId && gone.has(a.materialId)).map((a) => a.name)];
    if (deleted.length) { setError(`“${deleted[0]}” was deleted. Remove it from the message to send.`); return; }
    if (providerBlock) { return; }
    if (!agentReady) { setError(unavailable); return; }
    if (unsaved.length && !inboxId) { setError('Connect the library first.'); return; }

    const initialReadyIds = initialReady.map((a) => a.materialId);
    const initialReadyKeys = initialReady.map((a) => a.key);
    const mayNeedVisual = initialReadyIds.length > 0
      || value.mentions.some((m) => m.type === 'material')
      || (context.open_material_id !== null && context.open_material_id !== undefined);
    const requestKey = admissionKey(text, value, initialReadyIds, initialReadyKeys);
    const fallback = cachedFallback?.requestKey === requestKey ? cachedFallback : null;
    if (textOnly && (!mayNeedVisual || !fallback?.seam.textOnlyAvailable || resolveComposerSubmitGate({
      requiresVisual: true, seam: fallback.seam, explicitTextOnlyChoice: true,
    }).action !== 'send_text_only')) { return; }
    if (!textOnly && fallback?.seam.unsupported && !fallback.fromSend) {
      chooseModelRef.current?.focus();
      return;
    }

    const editorSnapshot = root.innerHTML;
    let leftDraft = !stillSelected(chats.getState());
    let targetChanged = !sameChoice(choice, currentChoice(chats.getState()));
    const unsubscribe = chats.subscribe((state) => {
      leftDraft ||= !stillSelected(state);
      targetChanged ||= !sameChoice(choice, currentChoice(state));
    });
    const targetCurrent = () => !targetChanged && !changingAgent.current.has(key)
      && sameChoice(choice, currentChoice(chats.getState()))
      && (!choice || !disabledModelProvider(agentOf(services.agents.getState().agents, choice.engine), choice.model));
    const stillAdmitting = () => !leftDraft && activation.current === admittedFrom
      && editorRef.current === root && root.innerHTML === editorSnapshot && targetCurrent()
      && latestContext.current === openContext
      && (selectionStore?.getState().selection ?? null) === selection;
    let owner = key;
    const submitted: SubmittedDraft = {
      nodes: [], detachedAttachments: null,
    };
    const restore = () => {
      if (!submitted.nodes.length) { return; }
      const currentEditor = draftKey.current === owner ? editorRef.current : null;
      const saved = drafts.get(owner) ?? [];
      const hasNext = currentEditor ? currentEditor.hasChildNodes() : saved.length > 0;
      // Reuse the old nodes and leave the new nodes (and the caret in them) alone.
      const restored = hasNext ? [...submitted.nodes, root.ownerDocument.createElement('br')] : submitted.nodes;
      if (currentEditor) {
        currentEditor.prepend(...restored);
        markGone(currentEditor, new Set(services.library.getState().gone));
        refresh();
      } else {
        drafts.set(owner, [...restored, ...saved]);
      }
    };

    // Lock this draft before preflight or material preparation enters its first await.
    draftState().setPosting(key, true);
    setError(null);
    try {
      if (mayNeedVisual && choice && !textOnly) {
        const pre = await client.call('POST /kb/chats/visual-preflight', {
          body: {
            chat_id: chatId, engine: choice.engine, model: choice.model, text,
            mentions: value.mentions, quotes: value.quotes, attachments: initialReadyIds, context,
          },
        }).catch(() => null); // The server remains authoritative if a preflight result is unavailable.
        if (!stillAdmitting() || draftState().getDraft(key).attachments !== initial.attachments) { return; }
        if (pre?.requires_visual && !pre.supported) {
          const { seam, locator } = seamFromPreflight(pre);
          setFallbacksByDraft((prev) => setDraftFallback(prev, key, {
            seam, draftText: text, attachmentKeys: initialReadyKeys, locator, requestKey,
          }));
          window.requestAnimationFrame(() => {
            if (activation.current === admittedFrom) { chooseModelRef.current?.focus(); }
          });
          return;
        }
      }

      if (!stillAdmitting() || draftState().getDraft(key).attachments !== initial.attachments) { return; }
      // After admission, detach only its snapshot. V2 can finish an admitted paste for its owner
      // while another tab is active, and any later handoff stays in the editor.
      submitted.nodes = Array.from(root.childNodes);
      clearEditor(root);
      lastPaste.current = null;
      refresh();

      let list = initial.attachments;
      if (unsaved.length && inboxId) {
        const keys = new Set(unsaved.map((a) => a.key));
        setAttachments((now) => now.map((a) => (keys.has(a.key) ? { ...a, state: 'adding', error: null } : a)));
        const preparing = draftState().getDraft(key).attachments;
        const saved = await Promise.all(unsaved.map((a) => saveMaterial('text', a.text, inboxId).then(
          (added) => ({ key: a.key, id: added.id as string | null, ready: added.ready, error: null }),
          (error_: unknown) => ({ key: a.key, id: null, ready: false, error: errorText(error_) }),
        )));
        const byKey = new Map(saved.map((r) => [r.key, r]));
        const current = draftState().getDraft(key).attachments;
        setAttachments((now) => now.map((a) => {
          const r = byKey.get(a.key);
          if (!r || a.state !== 'adding') { return a; }
          return r.id ? { ...a, state: 'ready', materialId: r.id, materialReady: r.ready, error: null }
            : { ...a, state: 'failed', error: r.error };
        }));
        // Preserve completed imports even if the admission that started them has since been cancelled.
        if (current !== preparing) { return; }
        list = draftState().getDraft(key).attachments;
      }
      if (!targetCurrent() || draftState().getDraft(key).attachments !== list || attachmentSendBlocker(list)) { return; }
      const latestGone = new Set(services.library.getState().gone);
      if (list.some((a) => a.materialId && latestGone.has(a.materialId))) {
        setAttachments((items) => items.map((a) => a.materialId && latestGone.has(a.materialId)
          ? { ...a, state: 'failed', error: 'This material was deleted.' }
          : a));
        return;
      }
      const ready = list.filter(isReadyAttachment);
      const sentKeys = new Set(ready.map((item) => item.key));
      const input: KbMessageInput = { text, mentions: value.mentions, quotes: value.quotes, attachments: ready.map((a) => a.materialId) };
      if (selection) { input.selection = { ...selection, intent: quick ?? 'ask' }; }
      if (textOnly) { input.text_only = true; }


      const onDelivered = () => {
        // New materials are held out of the wiki until the successful send.
        for (const a of ready) {
          if (a.inWiki && canAddAttachmentToWiki(a)) {
            ingestWhenReady(client, a.materialId, a.materialReady, (detail) => {
              draftState().setError(owner, `“${a.name}” is saved to Materials but couldn’t go to the wiki yet: ${detail} You can add it from Materials later.`);
            });
          }
        }
      };
      const inQueue = !nativeThread && chatId && queueWhileWorking;
      if (inQueue) {
        chats.getState().enqueue(chatId, { input, context, expectedTarget: mayNeedVisual && choice ? choice : undefined, onDelivered });
      }
      const result = inQueue ? { ok: true as const } : await chats.getState().send(input, context, {
        draftChatId: chatId,
        recordingMaterialId: recId && ready.some((item) => item.materialId === recId) ? recId : undefined,
        initialAgent: choice,
        expectedTarget: mayNeedVisual && choice ? choice : undefined,
        launch: (update) => transition(update, 'launch'),
        onDraftChatCreated: (createdId) => {
          draftState().move(key, createdId);
          owner = createdId;
        },
        onAwaitingOutcome: () => {
          submitted.detachedAttachments = ready;
          draftState().awaitOutcome(owner, sentKeys);
        },
      });
      if (!result.ok) {
        const refusal = result.visualRefusal;
        if (refusal && refusal.engine === choice?.engine && refusal.model_id === choice.model) {
          const { seam, locator } = seamFromPreflight(refusal);
          const attachmentKeys = ready.map((item) => item.key);
          setFallbacksByDraft((prev) => setDraftFallback(prev, owner, {
            seam, locator, draftText: text, attachmentKeys, fromSend: true,
            requestKey: admissionKey(text, value, input.attachments, attachmentKeys),
          }));
        } else {
          draftState().setError(owner, result.error, result.policyRefused);
        }
        return;
      }
      submitted.nodes = [];
      if (!submitted.detachedAttachments && sentKeys.size) {
        draftState().update(owner, (items) => items.filter((item) => !sentKeys.has(item.key)));
      }
      submitted.detachedAttachments = null;
      setFallbacksByDraft((prev) => clearDraftFallback(clearDraftFallback(prev, key), owner));
      if (input.selection && activation.current === admittedFrom
        && selectionStore?.getState().selection === selection) { clearSelection(); }
      if (!inQueue) { onDelivered(); }
    } catch (error) {
      draftState().setError(owner, errorText(error));
    } finally {
      unsubscribe();
      try {
        if (submitted.detachedAttachments?.length) {
          const goneNow = new Set(services.library.getState().gone);
          const restored = submitted.detachedAttachments.map((item): DraftAttachment => item.materialId && goneNow.has(item.materialId)
            ? { ...item, state: 'failed', error: 'This material was deleted.' } : item);
          draftState().update(owner, (items) => [...restored, ...items]);
        }
        restore();
      } finally {
        draftState().setPosting(owner, false);
      }
    }
  };

  /** Put a pasted-text card back into the field as plain text. */
  const pasteAsText = (itemKey: string) => {
    const root = editorRef.current;
    if (!root || !canChangeDraft()) { return; }
    const card = draftState().getDraft(key).attachments.find((a) => a.key === itemKey);
    if (card?.text === undefined || card.state === 'adding') { return; }
    lastPaste.current = null;
    setAttachments((list) => list.filter((a) => a.key !== itemKey));
    root.focus({ preventScroll: true });
    insertText(root, card.text);
    refresh();
  };

  const [dismissedCommand, setDismissedCommand] = useState('');
  const slash = nativeThread && bridge.bbCapability && paneActive && /^\/[\w.:-]*$/u.test(draftSnapshot.text)
    && !draftSnapshot.mentions.length && !draftSnapshot.quotes.length && dismissedCommand !== draftSnapshot.text;
  const suggestionsForCommand = useChatSkills(chatId, !!slash);
  const commands = suggestionsForCommand.skills?.filter((skill) => skill.enabled !== false
    && skill.command?.toLowerCase().startsWith(draftSnapshot.text.toLowerCase())) ?? [];
  const pickCommand = (command: string | null) => {
    const root = editorRef.current;
    if (!command || !root || !canChangeDraft()) { return; }
    clearEditor(root);
    root.focus();
    insertText(root, command + ' ');
    setActive(0);
    refresh();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== editorRef.current || event.nativeEvent.isComposing) { return; }
    if (lastPaste.current && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      pasteAsText(lastPaste.current);
      return;
    }
    if (slash) {
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); setDismissedCommand(draftSnapshot.text); return;
      }
      if (commands.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        setActive((value) => (value + (event.key === 'ArrowDown' ? 1 : -1) + commands.length) % commands.length);
        return;
      }
      if (commands[active] && (event.key === 'Enter' || event.key === 'Tab')) {
        event.preventDefault(); pickCommand(commands[active].command); return;
      }
    }
    if (popupOpen) {
      const count = mentions.options.length + (filesAvailable ? 1 : 0);
      if (count && event.key === 'ArrowDown') { event.preventDefault(); setActive((i) => (i + 1) % count); return; }
      if (count && event.key === 'ArrowUp') { event.preventDefault(); setActive((i) => (i - 1 + count) % count); return; }
      if (event.key === 'Tab') {
        event.preventDefault();
        const next = (scopes.indexOf(scope) + (event.shiftKey ? -1 : 1) + scopes.length) % scopes.length;
        selectScope(scopes[next] ?? 'All');
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (filesAvailable && active === 0) { pickFiles(); }
        else {
          const option = mentions.options[active - (filesAvailable ? 1 : 0)];
          if (option) { pickMention(option); }
        }
        return;
      }
    }
    if (popupOpen && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismissMention(); return; }
    if (pinned && event.key === 'Escape') { event.preventDefault(); clearPin(); return; }
    if (selection && event.key === 'Escape') { event.preventDefault(); clearSelection(); return; }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!event.repeat) { void submit(); }
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!canChangeDraft()) { event.preventDefault(); return; }
    if (handleImagePaste?.(event)) { lastPaste.current = null; return; }
    // Only plain text comes in: no foreign markup in the field.
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain');
    if (!isLongPaste(text) && editorRef.current && pasteLink(editorRef.current, text)) {
      lastPaste.current = null;
      refresh();
      return;
    }
    if (isLongPaste(text)) {
      // Too long for the field: a "Pasted text" card, like "+" → Paste text ("In wiki" off — decision 15).
      const key = attachmentKey();
      setAttachments((list) => [...list, {
        key, name: pastedName(text), source: 'text', state: 'ready', materialId: null, materialReady: true, error: null, inWiki: false, text,
      }]);
      lastPaste.current = key;
      return;
    }
    lastPaste.current = null;
    if (editorRef.current) { insertText(editorRef.current, text); }
    refresh();
  };

  const toggleDictation = async () => {
    if (!bridge.dictate) { return; }
    if (dictation.phase === 'recording') {
      const capture = captureRef.current;
      captureRef.current = null;
      setDictation({ phase: 'transcribing' });
      try {
        if (!capture) { throw new Error('Dictation capture is unavailable.'); }
        const clip = await capture.stop();
        const res = await bridge.dictate(clip.wav, speech?.languages[0]);
        if (!res.ok) { throw new Error(res.detail); }
        if (draftKey.current === key && editorRef.current && res.data.text.trim()) {
          editorRef.current.focus();
          insertText(editorRef.current, res.data.text.trim());
          refresh();
        } else if (res.data.text.trim()) {
          drafts.set(key, [...(drafts.get(key) ?? []), document.createTextNode(` ${res.data.text.trim()}`)]);
        }
      } catch (error_) {
        setError(`Dictation: ${errorText(error_)}`);
      } finally {
        setDictation({ phase: 'idle' });
      }
      return;
    }
    if (dictation.phase !== 'idle') { return; }
    setError(null);
    try {
      captureRef.current = await startCapture();
      setDictation({ phase: 'recording' });
    } catch (error_) {
      setError(errorText(error_));
    }
  };

  // The 2-minute limit stops dictation by itself.
  useEffect(() => {
    if (dictation.phase !== 'recording') { return undefined; }
    const timer = window.setTimeout(() => void toggleDictation(), DICTATION_MAX_S * 1000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dictation.phase]);

  const showHover = (target: EventTarget | null) => {
    const el = isElement(target) ? target.closest<HTMLElement>('.kb-token--quote') : null;
    if (!el?.dataset.full) { setHover(null); return; }
    const r = el.getBoundingClientRect();
    setHover({ text: el.dataset.full, left: r.left, top: r.top });
  };

  const mentionDrop = useMentionDrop();
  const canEdit = paneActive && !posting;
  const editingUrl = editingLink?.dataset.url;
  const placeholderShown = empty && dictation.phase === 'idle';
  const folderName = draftGroup && (folders.find(({ id }) => id === draftGroup.id)?.name ?? draftGroup.name);
  const focus = useComposerFocus(chatId);
  const hint = selection || pinned ? 'Ask about the selection…' : folderName ? `Ask about ${folderName}…` : placeholder ?? focus.placeholder;
  const filesAvailable = scope === 'All' && !!(bridge.nativeIntake || bridge.chooseMaterialFiles)
    && (mention?.query.toLowerCase().trim().split(/\s+/).every((word) => 'add files upload'.includes(word)) ?? false);
  // A query of several words stays a mention only while something matches; otherwise it is just text.
  const popupOpen = mention !== null && (!mention.query.includes(' ') || filesAvailable || mentions.loading || suggestions.options.length > 0);
  const dismissMention = () => { setMention(null); setScope('All'); };
  const pickFiles = () => {
    if (!mention || !canChangeDraft()) { return; }
    mention.node.deleteData(mention.start, mention.end - mention.start);
    refresh();
    void chooseFiles();
  };
  const canSend = !empty || attachments.some((a) => a.state === 'ready' || a.text !== undefined);
  const showMic = dictation.phase !== 'idle';
  const stopMessage = nativeThread
    ? (answering && !canSend ? chatId : null)
    : (answering && streaming && !isLocal(streaming.id) && !canSend ? streaming.id : null);
  const sendLabel = queueWhileWorking ? 'Queue message' : 'Send';
  const focusEditor = useCallback(() => editorRef.current?.focus({ preventScroll: true }), []);
  const composerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = composerRef.current;
    if (!el || !paneActive || !canEdit) { return; }
    const drop = (event: Event) => {
      const files = (event as CustomEvent<File[]>).detail;
      void draftState().addExternal(key, 'drop', files, nativeAttachmentIntake(bridge.nativeIntake, inboxId, materialSaved),
        wiki?.auto_add_files_links ?? true);
    };
    el.addEventListener('paper-files', drop);
    return () => el.removeEventListener('paper-files', drop);
  });
  const toggleWiki = (itemKey: string) => {
    if (canChangeDraft()) {
      setAttachments((list) => list.map((a) => a.key === itemKey && canAddAttachmentToWiki(a)
        ? { ...a, inWiki: !a.inWiki }
        : a));
    }
  };
  const removeAttachment = (itemKey: string) => {
    if (!canChangeDraft()) { return; }
    if (lastPaste.current === itemKey) { lastPaste.current = null; }
    setAttachments((list) => list.filter((a) => a.key !== itemKey && a.replaceKey !== itemKey));
  };
  const resolveVideo = (itemKey: string, proceed: boolean) => {
    if (canChangeDraft() && draftState().resolveVideo(key, itemKey, proceed)) { focusEditor(); }
  };

  return (
    <div className={chatId ? 'ch-dock' : 'hm hm48'} data-mode={focus.rules?.mode ?? 'library'} data-art={chatId ? undefined : 'creatures'}>
      {!chatId && paneActive && <Animals />}
      <div className={chatId ? 'cmp-slot' : 'hm-center'}>
      {recPhase === 'recording' && recId && (
        <QuickQuestions disabledReason={quickReason} onAsk={(q) => void askQuick(q)} onPrefill={prefillQuick} />
      )}
      {study && chatId && <StudyContextChip chatId={chatId} part={study} />}
      {paneActive && !providerBlock && activeFallback?.seam.unsupported && (
        <VisualFallbackCard
          seam={activeFallback.seam}
          busy={sending}
          chooseModelRef={chooseModelRef}
          onChooseModel={() => setPickerOpenSeq((n) => n + 1)}
          onContinueTextOnly={() => { void submit(undefined, { textOnly: true }); }}
        />
      )}
      {chatId && !nativeThread && <MessageQueue key={chatId} chatId={chatId} />}
      {canSend && queueWhileWorking && <p className="kb-queue-hint">Enter queues it — the agent reads it after this answer.</p>}
      {!chatId && paneActive && <HomeSheet />}
      <div ref={composerRef} className={chatId ? 'cmp' : 'cmp cmp--home'}
        data-state={stopMessage ? 'running' : canSend ? queueWhileWorking ? 'queue' : 'draft' : 'idle'} data-testid="composer" {...(canEdit ? mentionDrop.handlers : {})}>
        {chatId && onLatest && <button type="button" className="cmp-latest cmp-latest--pill" aria-label="Back to latest answer" onClick={onLatest}><PaperIcon name="arrow-down" /></button>}
          {nativeThread && paneActive && chatId &&
          <ContextMeter key={'context:' + chatId} chatId={chatId} cursor={open?.cursor} onBranch={onBranch} />}
        {canEdit && mentionDrop.overlay}
        {pinned && <div className="kb-pickbar" role="group" aria-label="Asking about a selection">
          <span className="kb-pickbar__what" title={pinned.dataset.full}><Icon name="pin" size={13} />{pinned.textContent}</span>
          <button type="button" className="kb-qbtn" disabled={!!quickReason || sending} onClick={() => void submit('explain')}>Explain more</button>
          <button type="button" className="kb-qbtn" onClick={() => {
            const source = pins.current.get(pinned)?.source;
            if (source?.isConnected) { source.click(); }
            else { setError('No source is linked to this selection.'); }
          }}>Where is this from?</button>
          <button type="button" className="kb-qbtn" disabled={!!quickReason || sending} onClick={() => void submit('wrong')}>That’s wrong</button>
          <IconButton icon="close" size="sm" label="Clear selection" onClick={clearPin} />
        </div>}
        {selection && (
          <SelectionPanel selection={selection} onClear={clearSelection} onQuick={(ask) => void submit(ask)}
            disabledReason={quickReason ?? (sending ? 'Sending…' : null)} />
        )}
        {slash && <div className="kb-mentions" role="listbox" aria-label="Skill commands">
          <div className="kb-mentions__group">Skills</div>
          {!commands.length && <p className="kb-mentions__note">{suggestionsForCommand.error ||
            (suggestionsForCommand.skills ? 'No skill starts with that' : 'Reading skills…')}</p>}
          {commands.map((skill, index) => (
            <button type="button" key={skill.id} role="option" aria-selected={index === active}
              className={'kb-mentions__item' + (index === active ? ' is-active' : '')}
              onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActive(index)}
              onClick={() => pickCommand(skill.command)}>
              <b>{skill.command}</b> <span className="kb-mentions__title">{skill.name} · {skill.description}</span>
            </button>
          ))}
        </div>}
        {popupOpen && (
          <MentionPopup scope={scope} onScope={selectScope} id={listId} options={mentions.options} active={active} loading={mentions.loading} error={mentions.error}
            onPick={pickMention} onHover={setActive} onFiles={filesAvailable ? pickFiles : undefined} />
        )}
        <AttachmentDraftStrip key={key} items={paneActive ? attachments : []} readOnly={posting} focusEditor={focusEditor}
          onReplace={bridge.nativeIntake ? (itemKey) => void chooseFiles(itemKey) : undefined}
          onToggleWiki={toggleWiki}
          onRemove={removeAttachment}
          onResolveVideo={resolveVideo}
          renderName={(a) => (a.text !== undefined ? <PastedCard attachment={a} text={a.text} onPasteAsText={() => pasteAsText(a.key)}
            onToggleWiki={() => toggleWiki(a.key)} readOnly={posting} composerRef={composerRef} /> : null)} />
        <div className="cmp-editor">
          {placeholderShown && <span className="cmp__field cmp-hint" aria-hidden="true">{hint}</span>}
          <div
            ref={editorRef}
            className="cmp__field"
            contentEditable={canEdit}
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-readonly={!canEdit || undefined}
            aria-label="Message"
            aria-placeholder={hint}
            aria-controls={popupOpen ? listId : undefined}
            aria-activedescendant={popupOpen && (mentions.options.length || filesAvailable) ? `${listId}-${active}` : undefined}
            aria-autocomplete="list"
            data-testid="message-input"
            onClick={(event) => {
              const link = isElement(event.target) ? event.target.closest<HTMLButtonElement>('button[data-url]') : null;
              if (link && canEdit) { setEditingLink(link); }
            }}
            onInput={() => { lastPaste.current = null; setActive(0); setDismissedCommand(''); refresh(); }}
            onKeyUp={(e) => { if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') { refresh(); } }}
            onMouseUp={refresh}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onBlur={() => window.setTimeout(dismissMention, 120)}
            onMouseOver={(e) => showHover(e.target)}
            onMouseLeave={() => setHover(null)}
          />
        </div>
        {canEdit && editingLink && editingUrl !== undefined && <EditLink link={{ url: editingUrl, label: editingLink.textContent ?? '' }}
          close={() => setEditingLink(null)} apply={(label, url) => {
            if (!canChangeDraft() || !editorRef.current?.contains(editingLink)) { return; }
            editingLink.replaceWith(url ? draftLink({ label, url }) : document.createTextNode(label));
            setEditingLink(null);
            editorRef.current.focus();
            refresh();
          }} />}
        {hover && (
          <div className="kb-tooltip kb-tooltip--quote" role="tooltip" style={{ left: hover.left, top: Math.max(8, hover.top - 8), transform: 'translateY(-100%)' }}>
            {hover.text}
          </div>
        )}
        <div className="cmp__bar">
          <AddToMessage onDictate={bridge.dictate && !showMic ? () => void toggleDictation() : undefined} key={'add:' + key} disabled={!canEdit} folder={folders.find((item) => item.system)?.name ?? 'Inbox'}
            onChoose={bridge.nativeIntake || bridge.chooseMaterialFiles ? (stage) => void chooseFiles(undefined, stage) : undefined}
            onAttach={(files) => { void draftState().addFiles(key, files, wiki?.auto_add_files_links ?? true); }}
            onDropFiles={(files) => files.map((file) => ({
              name: file.name, load: () => nativeAttachmentIntake(bridge.nativeIntake, inboxId, materialSaved)({ source: 'drop', file }),
            }))}
            onReference={(items) => {
              services.composer.getState().push(items.map((ref) => ({ kind: 'mention', ref })));
            }} />
          <ChatSearchButton focus={focus} />
          {chatId && onLatest && <button type="button" className="cmp-latest cmp-latest--bar" aria-label="Back to latest answer" onClick={onLatest}><PaperIcon name="arrow-down" /></button>}
          {paneActive && <ChatSkills key={chatId} chatId={nativeThread ? chatId : null} />}
          {nativeThread && paneActive && chatId && open?.plan && !open.archived &&
            <AgentPlanSheet key={chatId} chatId={chatId} plan={open.plan} composer={composerRef}
              waiting={!!open.waiting_for_user} working={!!answering} />}
          <span className="sp" />
          {dictation.phase === 'recording' && (
            <span className="kb-dictating" role="status"><span className="kb-dictating__dot" aria-hidden="true" />Listening</span>
          )}
          <AgentPicker choice={choice} existingChat={chatId !== null} openRequest={pickerOpenSeq}
            onChoose={(agent) => void chooseAgent(agent)} />
          {showMic && (bridge.dictate ? (
            <IconButton icon="mic" label={dictation.phase === 'recording' ? 'Stop dictation' : dictation.phase === 'transcribing' ? 'Recognising…' : 'Dictate'}
              aria-pressed={dictation.phase === 'recording'} active={dictation.phase === 'recording'}
              className={dictation.phase === 'recording' ? 'kb-mic is-on' : 'kb-mic'}
              disabled={dictation.phase === 'transcribing'} onClick={() => void toggleDictation()} tooltipPlacement="top" />
          ) : (
            <Tooltip text="Dictation isn’t available in this window" placement="top" describes>
              <button type="button" className="kb-iconbtn kb-iconbtn--md" aria-label="Dictate" aria-disabled="true"><Icon name="mic" size={16} /></button>
            </Tooltip>
          ))}
          {!nativeThread && queueWhileWorking && canSend && chatId && streaming && !isLocal(streaming.id) &&
            <IconButton icon="stop" label="Stop the answer" onClick={() => {
              void chats.getState().stop(chatId, streaming.id).then((result) => { if (!result.ok) { setError(result.error); } });
            }} />}
          {stopMessage && chatId ? (
            <Tooltip text="Stop the answer" placement="top">
              <button type="button" className="cmp-go" aria-label="Stop the answer"
                onClick={() => { void (async () => { replayStop(); const r = await chats.getState().stop(chatId, stopMessage); if (!r.ok) { setError(r.error); } })(); }}>
                <Icon name="stop" size={12} play={stopPlay} />
              </button>
            </Tooltip>
          ) : (
            <Tooltip text={providerBlock ? 'The selected provider is disabled' : `${sendLabel} (Enter)`} placement="top">
              <button type="button" className="cmp-go" aria-label={sendLabel} aria-disabled={!paneActive || !canSend || sending || !!blocker || !!providerBlock || undefined}
                onClick={() => void submit()} data-busy={sending || undefined}>
                <PaperIcon name={queueWhileWorking && canSend ? 'list-plus' : 'arrow-up'} />
              </button>
            </Tooltip>
          )}
        </div>
        {(providerBlock || error) && (
          <p className="kb-composer__error" role="alert">
            {providerBlock ?? error}
            {providerBlock || policyRefused ? <> <button type="button" className="kb-linkbtn" onClick={() => setPickerOpenSeq((n) => n + 1)}>
              {providerBlock ? 'Choose a model' : 'Choose another agent'}
            </button></>
              : agentError && !agentReady && <> <AgentFix agent={agent} /></>}
          </p>
        )}
      </div>
      {!chatId && paneActive && !canSend && <HomeQuestions disabled={!!quickReason || sending} ask={(text) => {
        const editor = editorRef.current;
        if (!editor || !isEmpty(editor) || !canChangeDraft()) { return; }
        editor.focus();
        insertText(editor, text);
        setEmpty(false);
        void submit();
      }} />}
      </div>
    </div>
  );
}

export type { KbQuote };
export { isSpeechFile };

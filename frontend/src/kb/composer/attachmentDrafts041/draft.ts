import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { errorText } from '../../api/client';
import type { Attachment } from '../Attach';

export type DraftAttachment = Attachment & {
  thumbnail?: Blob;
  previewUnavailable?: boolean;
  wikiIneligible?: boolean;
  importVideo?: () => Promise<AttachmentIntakeResult>;
  replaceKey?: string;
};

export interface Draft {
  readonly attachments: ReadonlyArray<DraftAttachment>;
  /** Posting locks editing. A recorded request only locks the next submit, not the next draft. */
  readonly sendPhase: 'idle' | 'posting' | 'awaiting-outcome';
  readonly error: string | null;
  readonly policyRefused: boolean;
}

export type ExternalAttachmentSource = 'drop' | 'clipboard';

/** The trusted adapter owns file validation, material intake and preview production. */
export interface AttachmentIntakeResult {
  id: string;
  ready: boolean;
  existing?: boolean;
  wikiIneligible?: boolean;
  thumbnail?: Blob;
  previewUnavailable?: boolean;
  name?: string;
}

export type PreparedAttachment = AttachmentIntakeResult | {
  name: string;
  importVideo: () => Promise<AttachmentIntakeResult>;
};

export type AttachmentIntake = (input: {
  source: ExternalAttachmentSource;
  file: File;
}) => Promise<PreparedAttachment>;

export interface DraftFile {
  name: string;
  load: () => Promise<PreparedAttachment>;
}

type DraftUpdate = (items: ReadonlyArray<DraftAttachment>) => ReadonlyArray<DraftAttachment>;

interface AttachmentDraftState {
  readonly drafts: ReadonlyMap<string, Draft>;
  getDraft(chatId: string): Draft;
  update(chatId: string, change: DraftUpdate): void;
  setPosting(chatId: string, posting: boolean): void;
  awaitOutcome(chatId: string, submittedKeys?: ReadonlySet<string>): void;
  setError(chatId: string, error: string | null, policyRefused?: boolean): void;
  move(source: string, destination: string): void;
  resolveVideo(chatId: string, itemKey: string, proceed: boolean): boolean;
  addFiles(chatId: string, files: ReadonlyArray<DraftFile>, inWiki: boolean, replaceKey?: string): Promise<void>;
  addExternal(
    chatId: string, source: ExternalAttachmentSource, files: ReadonlyArray<File>, intake: AttachmentIntake, inWiki: boolean,
  ): Promise<void>;
}

const EMPTY_DRAFT: Draft = { attachments: [], sendPhase: 'idle', error: null, policyRefused: false };
const MAX_ACTIVE_FILE_LOADS = 4;
export const NEW_CHAT_DRAFT = 'new';

/** Create once per renderer session. All mutations, including async completions, take a chat key. */
export function createAttachmentDraftStore() {
  let nextKey = 0;
  return createStore<AttachmentDraftState>()((set, get) => {
    let activeLoads = 0;
    const waiting: Array<() => void> = [];
    const changeDraft = (chatId: string, change: (draft: Draft) => Draft) => set((state) => {
      const previous = state.getDraft(chatId);
      const draft = change(previous);
      if (draft === previous) { return state; }
      const drafts = new Map(state.drafts);
      if (draft.attachments.length || draft.sendPhase !== 'idle' || draft.error) { drafts.set(chatId, draft); }
      else { drafts.delete(chatId); }
      return { drafts };
    });
    const loadFile = async (chatId: string, item: DraftAttachment, load: DraftFile['load']) => {
      let outcome: Partial<DraftAttachment>;
      try {
        const added = await load();
        if ('importVideo' in added) {
          outcome = { state: 'confirming', name: added.name, importVideo: added.importVideo };
        } else {
          if (!added.id) { throw new Error('The file could not be saved to Materials.'); }
          outcome = {
            state: 'ready',
            materialId: added.id,
            materialReady: added.ready,
            alreadyInLibrary: added.existing,
            thumbnail: added.thumbnail,
            previewUnavailable: added.previewUnavailable,
            ...(added.wikiIneligible && { wikiIneligible: true, inWiki: false }),
            ...(added.name && { name: added.name }),
          };
        }
      } catch (error) {
        outcome = { state: 'failed', error: errorText(error) };
      }
      get().update(chatId, (items) => {
        if (!items.some((entry) => entry.key === item.key && entry.state === 'adding')) { return items; }
        const confirming = outcome.state === 'confirming';
        return items
          .filter((entry) => confirming || entry.key !== item.replaceKey)
          .map((entry) => entry.key === item.key
            ? { ...entry, ...outcome, replaceKey: confirming ? item.replaceKey : undefined }
            : entry);
      });
    };
    const scheduleLoad = async (chatId: string, item: DraftAttachment, load: DraftFile['load']) => {
      // Share the limit across drafts and batches, including a video after explicit confirmation.
      if (activeLoads >= MAX_ACTIVE_FILE_LOADS) { await new Promise<void>((resolve) => { waiting.push(resolve); }); }
      else { activeLoads++; }
      try {
        if (get().getDraft(chatId).attachments.some((entry) => entry.key === item.key && entry.state === 'adding')) {
          await loadFile(chatId, item, load);
        }
      } finally {
        const next = waiting.shift();
        if (next) { next(); } // Transfer the slot to the oldest queued file.
        else { activeLoads--; }
      }
    };
    const addFiles: AttachmentDraftState['addFiles'] = async (chatId, files, inWiki, replaceKey) => {
      if (!files.length || get().getDraft(chatId).sendPhase === 'posting') { return; }
      const { attachments } = get().getDraft(chatId);
      const replaced = attachments.find((item) => item.key === replaceKey && item.state === 'failed');
      if (replaceKey && (!replaced || attachments.some((item) => item.replaceKey === replaceKey))) { return; }
      const pending = files.map(({ name, load }) => {
        const item: DraftAttachment = {
          key: `external-att-${++nextKey}`,
          name,
          source: 'file',
          state: 'adding',
          materialId: null,
          error: null,
          inWiki: replaced?.inWiki ?? inWiki,
          materialReady: false,
          replaceKey,
        };
        return { load, item };
      });
      // Keep the failed file until a replacement proceeds, so cancelling a video leaves it actionable.
      get().update(chatId, (items) => [...items, ...pending.map(({ item }) => item)]);
      await Promise.all(pending.map(({ load, item }) => scheduleLoad(chatId, item, load)));
    };
    return {
      drafts: new Map(),
      getDraft: (chatId) => get().drafts.get(chatId) ?? EMPTY_DRAFT,
      update: (chatId, change) => changeDraft(chatId, (draft) => {
        const attachments = change(draft.attachments);
        return attachments === draft.attachments ? draft : { ...draft, attachments };
      }),
      setPosting: (chatId, posting) => changeDraft(chatId, (draft) => {
        const sendPhase = posting ? 'posting' : 'idle';
        return sendPhase === draft.sendPhase ? draft : { ...draft, sendPhase };
      }),
      awaitOutcome: (chatId, submittedKeys) => changeDraft(chatId, (draft) => draft.sendPhase !== 'posting' ? draft : {
        ...draft,
        sendPhase: 'awaiting-outcome',
        attachments: submittedKeys?.size ? draft.attachments.filter((item) => !submittedKeys.has(item.key)) : draft.attachments,
      }),
      setError: (chatId, error, policyRefused = false) => changeDraft(chatId, (draft) =>
        error === draft.error && policyRefused === draft.policyRefused ? draft : { ...draft, error, policyRefused }),
      move: (source, destination) => set((state) => {
        const draft = state.drafts.get(source);
        if (!draft) { return state; }
        const drafts = new Map(state.drafts);
        drafts.delete(source);
        drafts.set(destination, draft);
        return { drafts };
      }),
      resolveVideo: (chatId, itemKey, proceed) => {
        const state = get();
        const draft = state.getDraft(chatId);
        const item = draft.attachments.find((entry) => entry.key === itemKey && entry.state === 'confirming');
        if (draft.sendPhase === 'posting' || !item?.importVideo) { return false; }
        if (!proceed) {
          state.update(chatId, (items) => items.filter((entry) => entry.key !== itemKey));
        } else {
          const load = item.importVideo;
          // Consume the decision before entering the import boundary, including on repeated activation.
          state.update(chatId, (items) => items
            .filter((entry) => entry.key !== item.replaceKey)
            .map((entry) => entry.key === itemKey
              ? { ...entry, state: 'adding', importVideo: undefined, replaceKey: undefined }
              : entry));
          void scheduleLoad(chatId, item, load);
        }
        return true;
      },
      addFiles,
      addExternal: (chatId, source, files, intake, inWiki) => addFiles(chatId, files.map((file) => ({
        name: file.name || (source === 'clipboard' ? 'Clipboard image' : 'Dropped file'),
        load: () => intake({ file, source }),
      })), inWiki),
    };
  });
}

export type AttachmentDraftStore = ReturnType<typeof createAttachmentDraftStore>;

export function useAttachmentDraft(store: AttachmentDraftStore, chatId: string | null): Draft {
  return useStore(store, (state) => chatId === null ? EMPTY_DRAFT : state.drafts.get(chatId) ?? EMPTY_DRAFT);
}

export function canAddAttachmentToWiki(item: DraftAttachment): boolean {
  return item.source !== 'existing' && !item.alreadyInLibrary && !item.wikiIneligible
    && item.state !== 'failed' && (item.source !== 'file' || item.state === 'ready');
}

/** Check both in the send handler and when presenting the send control. */
export function attachmentSendBlocker(items: ReadonlyArray<DraftAttachment>): string | null {
  if (items.some((item) => item.state === 'confirming')) { return 'Confirm or cancel the video import before sending.'; }
  const failed = items.find((item) => item.state === 'failed');
  if (failed) {
    const reason = failed.error || 'Attachment failed.';
    const punctuation = /[.!?]$/.test(reason) ? '' : '.';
    return `${failed.name}: ${reason}${punctuation} Remove or replace before sending.`;
  }
  return items.some((item) => item.state === 'adding') ? 'Preparing attachments…' : null;
}

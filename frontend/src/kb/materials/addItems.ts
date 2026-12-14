// What "+ Material" sends, decided without the UI: file type by extension, link vs text, and the
// route per item (API-B2 §4; package-1 routes for files, text and speech imports).

import { DOCUMENT_EXTENSIONS, IMAGE_EXTENSIONS, SPEECH_EXTENSIONS, VIDEO_EXTENSIONS } from '../../api/bridge';
import type { NativeIntakeApi, NativeIntakeImportRequest } from '../../api/bridge';
import type { KbEndpoints, KbKeys, KbLinkInfo, KbMaterialSummary, KbSpeechMaterial, KbSpeechSettings } from '../../api/kb/types.gen';
import type { SettingsSection } from '../state/ui';
import { KbApiError } from '../api/client';
import type { KbClient } from '../api/client';

const SPEECH_EXT = new Set<string>(SPEECH_EXTENSIONS);
const VIDEO_EXT = new Set<string>(VIDEO_EXTENSIONS);
const DOCUMENT_EXT = new Set<string>(DOCUMENT_EXTENSIONS);
const IMAGE_EXT = new Set<string>(IMAGE_EXTENSIONS);

/** `unsupported`: SKAZ can't read it (a dropped `.rtf`, `.html`…); the row says so before Add (QA B2, B15). */
export type FileKind = 'speech' | 'document' | 'image' | 'unsupported';

export const UNSUPPORTED_FILE = 'SKAZ can’t read this type. It adds PDF, DOCX, Markdown (.md), text (.txt), images (JPEG, PNG, WebP, HEIC), audio and video.';

export interface FileItem {
  id: string;
  type: 'file';
  path: string;
  name: string;
  size: number | null;
  kind: FileKind;
  video: boolean;
  selectionId?: string;
  sha256?: string;
}
export interface LinkItem {
  id: string; type: 'link'; url: string; info: KbLinkInfo | null; classifying: boolean; error: string | null;
  /** Article with an embedded video: what to take (text / video / both). */
  mode: 'text' | 'video' | 'both';
  /** W-3: a site link saved as the whole page (`POST /kb/materials/web`) instead of the article. */
  page?: boolean;
}
export interface TextItem { id: string; type: 'text'; text: string }
export type AddItem = FileItem | LinkItem | TextItem;

let seq = 0;
const nextId = () => `add-${++seq}`;

export function extensionOf(name: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m?.[1]?.toLowerCase() ?? '';
}

export function fileItem(
  path: string,
  name: string,
  size: number | null,
  extra?: { selectionId?: string; sha256?: string },
): FileItem {
  const ext = extensionOf(name);
  const kind: FileKind = SPEECH_EXT.has(ext)
    ? 'speech'
    : DOCUMENT_EXT.has(ext)
      ? 'document'
      : IMAGE_EXT.has(ext)
        ? 'image'
        : 'unsupported';
  const item: FileItem = {
    id: nextId(),
    type: 'file',
    path,
    name,
    size,
    kind,
    video: VIDEO_EXT.has(ext),
  };
  if (extra?.selectionId) { item.selectionId = extra.selectionId; }
  if (extra?.sha256) { item.sha256 = extra.sha256; }
  return item;
}

export const NOT_A_LINK = 'Not a valid link. SKAZ opens web addresses that start with http:// or https:// and have no spaces.';

/** One pasted line: a web address becomes a link, anything else is text (no length limit). A single
 * line that looks like an address but isn't a usable one is said to be so, not saved as text (QA B24). */
export function pasteItem(raw: string): LinkItem | TextItem | null {
  const text = raw.trim();
  if (!text) { return null; }
  if (/^https?:\/\/\S+$/i.test(text)) {
    return { id: nextId(), type: 'link', url: text, info: null, classifying: true, error: null, mode: 'text' };
  }
  if (!text.includes('\n') && /^[a-z][a-z0-9+.-]*:\/\/\S/i.test(text)) {
    return { id: nextId(), type: 'link', url: text, info: null, classifying: false, error: NOT_A_LINK, mode: 'text' };
  }
  return { id: nextId(), type: 'text', text };
}

/** Speech that needs a spoken language and may be translated: audio/video files and video links. */
export function isSpeech(item: AddItem): boolean {
  if (item.type === 'file') { return item.kind === 'speech'; }
  if (item.type === 'link') { return item.info?.kind === 'video'; }
  return false;
}

/** Decision 3 (01-LOCAL-VISUAL-PROCESSING): local video files are transcribed for audio only. */
export const LOCAL_VIDEO_AUDIO_ONLY_NOTICE = 'SKAZ transcribes the audio only. It doesn’t save the video or its frames.';

/** A local video file (audio track is transcribed; video and frames are not saved). */
export function isLocalVideo(item: AddItem): boolean {
  return item.type === 'file' && item.kind === 'speech' && item.video;
}

/** Decision 15: files and links go to the wiki by default, pasted text does not. */
export function wikiDefault(items: ReadonlyArray<AddItem>, settings: { files: boolean; text: boolean }): boolean {
  if (items.length === 0) { return settings.files; }
  return items.some((i) => i.type !== 'text') ? settings.files : settings.text;
}

export function itemTitle(item: AddItem): string {
  if (item.type === 'file') { return item.name; }
  if (item.type === 'link') { return item.info?.title ?? item.url; }
  const first = (item.text.split('\n')[0] ?? '').trim();
  return first.length > 60 ? `${first.slice(0, 59)}…` : first;
}

export function itemMeta(item: AddItem): string {
  if (item.type === 'file') {
    if (item.kind === 'unsupported') { return UNSUPPORTED_FILE; }
    const kind = item.kind === 'speech' ? (item.video ? 'Video' : 'Audio') : extensionOf(item.name).toUpperCase() || 'File';
    return item.size !== null ? `${kind} · ${formatBytes(item.size)}` : kind;
  }
  if (item.type === 'link') {
    if (item.classifying) { return 'Checking the link…'; }
    if (item.error) { return item.error; }
    const info = item.info;
    if (!info) { return 'Link'; }
    // The backend's label already says where and what ("YouTube · 0:19", "habr.com · article"):
    // one label per row, the exact length (QA B22).
    if (info.label) { return info.label; }
    const label = info.kind === 'video' ? 'Video' : info.kind === 'pdf' ? 'PDF' : info.kind === 'site' ? 'Article'
      : info.kind === 'audio_file' ? 'Audio file' : 'Video file';
    return `${info.domain} · ${label}`;
  }
  return `Text · ${item.text.length.toLocaleString('en-GB')} characters`;
}

export function formatBytes(n: number): string {
  if (n < 1024) { return `${n} B`; }
  if (n < 1024 ** 2) { return `${(n / 1024).toFixed(0)} KB`; }
  if (n < 1024 ** 3) { return `${(n / 1024 ** 2).toFixed(1)} MB`; }
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export function formatDuration(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) { return `${min} min`; }
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

/** Why audio and video can't be imported right now, and the Settings place that fixes it (QA B6). */
export interface SpeechBlock {
  reason: string;
  section: SettingsSection;
  action: string;
}

const REC = { section: 'rec', action: 'Open Recording & speech' } as const;
const KEYS = { section: 'conn', action: 'Open Agents & models' } as const;

/**
 * The import's own checks (`import_service._admit`, `asr_providers.check_import`), asked before Add:
 * Soniox needs the consent and its key, the on-device model must be downloaded. `null`: ready, or
 * not known (the import itself still refuses with its reason).
 */
export function speechBlock(speech: KbSpeechSettings | null, keys: KbKeys | null): SpeechBlock | null {
  if (!speech) { return null; }
  const key = (id: 'soniox' | 'openai') => keys?.providers.find((p) => p.id === id)?.configured;
  if (speech.provider === 'local_whisper') {
    if (speech.local_model.state === 'ready') { return null; }
    const doing = speech.local_model.state === 'downloading' ? 'is still downloading' : 'isn’t downloaded yet';
    return { reason: `The speech model on this computer ${doing}. Download it in Settings → Recording & speech → Speech model on this computer.`, ...REC };
  }
  const name = speech.provider === 'openai' ? 'OpenAI' : 'Soniox';
  if (!speech.cloud_consent) {
    return { reason: `Importing sends the audio to ${name}. Turn on “Send audio to Soniox” in Settings → Recording & speech.`, ...REC };
  }
  if (key(speech.provider === 'openai' ? 'openai' : 'soniox') === false) {
    return { reason: `${name} has no API key. Add one in Settings → Agents & models.`, ...KEYS };
  }
  return null;
}

export interface AddOptions {
  folderId: string;
  /** Spoken language of audio/video; null = detect. */
  language: string | null;
  translate: boolean;
  /** Decision 15: the user's "Add to wiki" switch, sent with the request; the backend honours it. */
  toWiki: boolean;
  /** Explicit, on-device text recognition for newly selected image files only. */
  imageOcr?: boolean;
  /** V1 native intake selection import when available on the Electron bridge. */
  importSelection?: NativeIntakeApi['importSelection'];
}

export interface Added {
  materialId: string;
  /** Ready now (files, text) or still processing (imports, links). */
  ready: boolean;
  /** N2: the same file / address / DOI was already in the library — this is that material; nothing new was added. */
  existing?: { title: string; failed?: boolean };
  /** Mode "both": the video beside the article. */
  part?: 'video';
  /** Mode "both": why the video beside the article was not added. */
  videoFailure?: string;
  noRecognizedText?: boolean;
}

/** N2: what the Add list says under an item that is already in the library. */
export const ALREADY_IN_LIBRARY = 'This is already in your library';

/** N2 (Q1 n2 M1): the line left under an item after Add — `null` when everything it named was added new.
 *  In mode "both" each part is told as it is: the article and the video may each be new, already there or
 *  (the video) not added. `openId` is the material "Open it" opens. */
export function addedNote(made: ReadonlyArray<Added>): { openId: string; text: string } | null {
  const article = made.find((m) => m.part !== 'video');
  if (!article) { return null; }
  if (article.noRecognizedText && !article.existing) {
    return { openId: article.materialId, text: 'Image saved. No searchable text was recognized on this computer.' };
  }
  const video = made.find((m) => m.part === 'video');
  const failure = article.videoFailure;
  if (!video && !failure) {
    if (!article.existing) { return null; }
    // A failed one is still that material (its page offers Retry); the line says so instead of hiding it.
    return { openId: article.materialId, text: article.existing.failed ? `${ALREADY_IN_LIBRARY}, but it failed to process` : ALREADY_IN_LIBRARY };
  }
  if (article.existing) {
    if (video?.existing) { return { openId: article.materialId, text: 'The article and the video are already in your library' }; }
    if (video) { return { openId: article.materialId, text: 'The article is already in your library; the video was added' }; }
    return { openId: article.materialId, text: `The article is already in your library; the video wasn’t added: ${failure}` };
  }
  if (video?.existing) { return { openId: video.materialId, text: 'The article was added; the video is already in your library' }; }
  if (failure) { return { openId: article.materialId, text: `The article was added; the video wasn’t added: ${failure}` }; }
  return null;
}

function fromSpeech(view: Pick<KbSpeechMaterial, 'material_id' | 'status' | 'title' | 'already_in_library'>): Added {
  const added: Added = { materialId: view.material_id, ready: view.status === 'ready' };
  if (view.already_in_library) { added.existing = { title: view.title, failed: view.status === 'failed' }; }
  return added;
}

function fromSummary(m: Pick<KbMaterialSummary, 'id' | 'status' | 'title'>, existing = false): Added {
  const added: Added = { materialId: m.id, ready: m.status === 'ready' };
  if (existing) { added.existing = { title: m.title, failed: m.status === 'failed' }; }
  return added;
}

function speechStatus(value: unknown): value is KbSpeechMaterial['status'] {
  return value === 'recording' || value === 'processing' || value === 'ready' || value === 'failed';
}

function materialStatus(value: unknown): value is KbMaterialSummary['status'] {
  return value === 'recording' || value === 'processing' || value === 'ready' || value === 'failed';
}

/** Send one item; returns the materials it created (a link in mode "both" makes two). */
export async function submitItem(client: KbClient, item: AddItem, o: AddOptions): Promise<Array<Added>> {
  // N2: the same video link / media file already in the library answers with that material (200).
  if (item.type === 'file') {
    const imageOcr = item.kind === 'image' && o.imageOcr === true;
    const toWiki = item.kind === 'image' ? false : o.toWiki;
    if (item.selectionId && o.importSelection) {
      const request: NativeIntakeImportRequest = {
        selectionId: item.selectionId,
        folderId: o.folderId,
        toWiki,
        language: o.language,
        translate: o.translate,
      };
      if (imageOcr) { request.imageOcr = true; }
      const res = await o.importSelection(request);
      if (!res.ok) { throw new KbApiError(res.status, res.detail || `Request failed (${res.status}).`, res.code); }
      const data: unknown = res.data;
      if (data !== null && typeof data === 'object') {
        if (item.kind === 'speech' && 'material_id' in data && typeof data.material_id === 'string'
          && 'title' in data && typeof data.title === 'string' && 'status' in data && speechStatus(data.status)) {
          return [fromSpeech({ material_id: data.material_id, title: data.title, status: data.status,
            already_in_library: 'already_in_library' in data && data.already_in_library === true })];
        }
        if (item.kind !== 'speech' && 'material' in data && data.material !== null && typeof data.material === 'object') {
          const material = data.material;
          if ('id' in material && typeof material.id === 'string' && 'title' in material && typeof material.title === 'string'
            && 'status' in material && materialStatus(material.status)) {
            const added = fromSummary({ id: material.id, title: material.title, status: material.status },
              'already_in_library' in data && data.already_in_library === true);
            if (imageOcr && 'fragment_count' in material && material.fragment_count === 0) {
              added.noRecognizedText = true;
            }
            return [added];
          }
        }
      }
      throw new Error('The desktop returned an invalid material.');
    }
    if (item.kind === 'speech') {
      const view = await client.call('POST /kb/imports', { body: { path: item.path, folder_id: o.folderId, translate: o.translate, language: o.language, to_wiki: o.toWiki } });
      return [fromSpeech(view)];
    }
    const fileBody: KbEndpoints['POST /kb/materials/file']['body'] = {
      path: item.path, folder_id: o.folderId, to_wiki: toWiki,
    };
    if (imageOcr) { fileBody.image_ocr = true; }
    const added = await client.call('POST /kb/materials/file', { body: fileBody });
    const result = fromSummary(added.material, added.already_in_library === true);
    if (imageOcr && added.material.fragment_count === 0) { result.noRecognizedText = true; }
    return [result];
  }
  if (item.type === 'text') {
    const added = await client.call('POST /kb/materials/text', { body: { text: item.text, folder_id: o.folderId, to_wiki: o.toWiki } });
    return [fromSummary(added.material)];
  }
  // A plain video link goes to the speech import (spoken language + translation apply);
  // an article with a video asks text/video/both and goes to /kb/materials/link (§4).
  if (item.info?.kind === 'video') {
    const view = await client.call('POST /kb/imports', { body: { url: item.url, folder_id: o.folderId, translate: o.translate, language: o.language, to_wiki: o.toWiki } });
    return [fromSpeech(view)];
  }
  // W-3: the whole page as SKAZ fetched it, then the normal ingest (when the switch is on).
  if (item.page && item.info?.kind === 'site' && !item.info.embedded_video) {
    const material = await client.call('POST /kb/materials/web', { body: { url: item.url, folder_id: o.folderId, to_wiki: o.toWiki } });
    return [fromSummary(material)];
  }
  const body: KbEndpoints['POST /kb/materials/link']['body'] = { url: item.url, folder_id: o.folderId, to_wiki: o.toWiki };
  if (item.info?.embedded_video) { body.mode = item.mode; }
  const added = await client.call('POST /kb/materials/link', { body });
  const article = fromSummary(added.material, added.already_in_library === true);
  if (added.video_failure_reason) { article.videoFailure = added.video_failure_reason; }
  if (!added.video) { return [article]; }
  return [article, { ...fromSummary(added.video, added.video_already_in_library === true), part: 'video' }];
}

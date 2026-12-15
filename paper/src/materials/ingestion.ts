import { api, get, invalidate, report, send, toast } from '../core';
import type { KbAddLink, KbLinkInfo, KbMaterialAdded, KbMaterialSummary, KbSpeechMaterial, MaterialIntakeBatch, TrustedMaterialSelection } from '../types';
import { plural } from '../reference/core';
import type { TAG } from './reference';
import { changed } from './actions';
import type { Named } from './actions';
import { INBOX, catalog } from './catalog';
import type { Material, Page } from './catalog';

type Mode = NonNullable<KbAddLink['mode']>;
export type Input = {
  key: string;
  name: string;
  kind?: keyof typeof TAG;
  keep: string;
  size?: number;
  speech?: boolean;
  text?: string;
  link?: string;
  checkedLink?: boolean;
  mode?: Mode;
  file?: Pick<TrustedMaterialSelection, 'selectionId' | 'route' | 'sha256'>;
  error?: string;
  duplicate?: string;
};
export type Track = {
  key: string;
  name: string;
  id?: string;
  folder: string;
  stage: 'waiting' | 'reading' | 'done' | 'failed' | 'duplicate';
  info?: string;
  progress?: number | null;
};
type Options = {folderId: string; folder: string; toWiki: boolean | null; language: string | null; chatId?: string};
const key = () => crypto.randomUUID();

export function native() {
  if (!api.nativeIntake) {throw new Error('The system file picker is unavailable.');}
  return api.nativeIntake;
}

function fromFile(file: TrustedMaterialSelection): Input {
  const video = /^(mp4|m4v|mov|mkv|webm|avi)$/.test(file.ext);
  const tags = {pdf: 'pdf', text: 'text', presentation: 'slides', docx: 'docx', image: 'image', speech: video ? 'video' : 'audio'} as const;
  const descriptions = {
    pdf: 'the text, figures and tables', text: 'the text as a note', presentation: 'slide pictures, their text and notes',
    docx: 'the document text', image: 'the picture and any readable text', speech: 'the transcript',
  };
  return {
    key: key(), name: file.name, size: file.size, kind: tags[file.category], keep: descriptions[file.category],
    speech: file.route === 'speech', file: {selectionId: file.selectionId, route: file.route, sha256: file.sha256},
  };
}

export function inputs(batch: MaterialIntakeBatch): Array<Input> {
  return [
    ...batch.accepted.map(fromFile),
    ...batch.rejected.map(item => ({key: key(), name: item.name, keep: '', error: item.reason})),
  ];
}

const linkOnly = /^https?:\/\/\S+$/i;
export function isLinks(raw: string) {
  return raw.trim().split(/\s+/).every(token => linkOnly.test(token));
}
export function fromText(raw: string): Array<Input> {
  const text = raw.trim();
  if (!text) {return [];}
  if (isLinks(text)) {return text.split(/\s+/).map(link => {
    const item = {key: key(), kind: 'link' as const, name: link.replace(/^https?:\/\//i, ''), link};
    try {
      const url = new URL(link);
      if (url.username || url.password || link.length > 4096) {throw new Error();}
      const speech = /(^|\.)(youtu\.be|youtube\.com|vk\.com|vkvideo\.ru|rutube\.ru|vimeo\.com)$/i.test(url.hostname);
      const media = /\.(mp4|mov|m4v|webm|mkv|mp3|m4a|wav|ogg|flac|aac|opus)$/i.test(url.pathname);
      return {...item, speech, keep: speech ? 'the transcript' : 'the article text and its pictures from ' + url.hostname,
        error: media ? 'Choose the downloaded audio or video file instead.' : undefined};
    } catch { return {...item, name: 'Link', link: undefined, keep: '', error: 'Enter a valid web address.'}; }
  });}
  const count = text.split(/\s+/).length;
  return [{key: key(), text, kind: 'text', name: (text.split('\n', 1)[0] ?? '').slice(0, 64) + (text.length > 64 ? '…' : ''),
    keep: `${plural(count, 'word', 'words')} as a note`}];
}

export async function duplicate(item: Input) {
  const identity = item.link ? {url: item.link} : item.file?.sha256 ? {sha256: item.file.sha256} : null;
  if (!identity || item.error) {return undefined;}
  const {id} = await send<{id: string | null}>('POST', catalog + '/duplicate', identity);
  return id ?? undefined;
}

// Only the explicit Add action can contact a pasted address. An embedded
// transcript needs a second choice before any recording can leave the machine.
export async function embeddedChoices(items: Array<Input>, signal: AbortSignal) {
  const checks = new Map<string, {video: boolean; error?: string}>();
  for (const item of items) {
    // IPC may finish an in-flight check after Cancel. Never start the next one.
    if (signal.aborted) {break;}
    if (!item.link || item.checkedLink || item.mode || item.speech || /\.pdf(?:\?|#|$)/i.test(item.link)) {continue;}
    try {
      const info = await send<KbLinkInfo>('POST', '/kb/links/classify', {url: item.link, probe: false});
      checks.set(item.key, info.supported ? {video: !!info.embedded_video} :
        {video: false, error: info.note?.trim() || 'This link is not supported.'});
    } catch (error) {
      checks.set(item.key, {video: false, error: error instanceof Error && error.message.trim() || 'Couldn’t check this link.'});
    }
  }
  return checks;
}

function track(row: Track) {
  window.dispatchEvent(new CustomEvent<Track>('paper:intake-status', {detail: row}));
}

function imported(value: unknown): value is KbMaterialAdded | KbSpeechMaterial {
  if (!value || typeof value !== 'object') {return false;}
  const entry = 'material' in value ? value.material : value;
  return !!entry && typeof entry === 'object'
    && ('material' in value ? 'id' in entry && typeof entry.id === 'string'
      : 'material_id' in entry && typeof entry.material_id === 'string')
    && 'title' in entry && typeof entry.title === 'string'
    && 'status' in entry && typeof entry.status === 'string';
}

async function commit(item: Input, options: Options): Promise<KbSpeechMaterial | KbMaterialAdded> {
  const {folderId, toWiki, language} = options;
  if (item.file) {
    const result = await native().importSelection({
      selectionId: item.file.selectionId, folderId, toWiki, language, imageOcr: item.file.route === 'image',
    });
    if (!result.ok) {throw new Error(result.detail);}
    if (!imported(result.data)) {
      throw new Error('Couldn’t read this file.');
    }
    const value = result.data;
    if (item.file.route === 'image' && toWiki && 'material' in value && !value.already_in_library
        && value.material.status === 'ready' && value.material.fragment_count) {
      // The native image boundary always disables automatic ingestion.
      await send('POST', '/kb/materials/' + encodeURIComponent(value.material.id) + '/ingest').catch(report);
    }
    return value;
  }
  const base = {folder_id: folderId, to_wiki: toWiki};
  if (item.link) {return send<KbMaterialAdded>('POST', '/kb/materials/link', {
    ...base, url: item.link, mode: item.mode ?? 'text', language,
  } satisfies KbAddLink);}
  if (item.text) {return send<KbMaterialAdded>('POST', '/kb/materials/text', {...base, text: item.text});}
  throw new Error('Nothing to add.');
}

export async function importItems(items: Array<Input>, options: Options) {
  const refs = new Map<string, Named>();
  const row = (item: Input, stage: Track['stage']): Track =>
    ({key: item.key, name: item.name, folder: options.folder, stage});
  function added(item: Input, m: KbMaterialSummary | KbSpeechMaterial, duplicate?: boolean, issue?: string | null) {
    const id = 'id' in m ? m.id : m.material_id;
    const ready = m.status === 'ready';
    const wiki = 'wiki_state' in m ? m.wiki_state : undefined;
    const active = wiki === 'queued' || wiki === 'processing' || (!duplicate && options.toWiki && wiki !== 'in_wiki');
    const stage = duplicate ? 'duplicate' : issue || m.status === 'failed' ? 'failed' : ready && !active ? 'done' : 'reading';
    track({...row(item, stage), id, name: m.title, info: issue || undefined});
    if (!issue && m.status !== 'failed') {refs.set(id, {id, title: m.title});}
  }
  for (const item of items) {track(row(item, 'waiting'));}
  // Native selections may each represent multi-GB videos. Make earlier
  // additions visible even while the next file is still being processed.
  let refreshed = -Infinity;
  for (const [index, item] of items.entries()) {
    try {
      const result = await commit(item, options);
      if ('material' in result) {
        added(item, result.material, result.already_in_library, result.failure_reason);
        if (result.video) {added({...item, key: key()}, result.video, result.video_already_in_library);}
        if (result.video_failure_reason) {toast(result.video_failure_reason, 'error');}
      } else {
        added(item, result, result.already_in_library, result.error);
      }
    } catch (error) {
      const info = error instanceof Error ? error.message : 'Couldn’t add this material.';
      track({...row(item, 'failed'), info});
      toast(info, 'error');
    }
    if (index + 1 < items.length && performance.now() - refreshed > 750) {
      refreshed = performance.now();
      invalidate('materials:paper:list:');
    }
  }
  changed();
  if (options.chatId !== undefined && refs.size) {
    window.dispatchEvent(new CustomEvent('paper:attach', {detail: {chatId: options.chatId, items: [...refs.values()]}}));
  }
}

export async function attach(batch: MaterialIntakeBatch, chatId: string) {
  const items = inputs(batch);
  const bad = items.find(row => row.error);
  if (bad?.error) {toast(bad.error, 'error');}
  const valid = items.filter(row => !row.error);
  if (!valid.length) {return;}
  await importItems(valid, {folderId: INBOX, folder: 'Inbox', language: null, toWiki: null, chatId});
}

// Follow only active imports. Never fetch a full transcript for progress.
export async function readActive(rows: Array<Track>) {
  const ids = [...new Set(rows.flatMap(r => r.stage === 'reading' && r.id ? [r.id] : []))];
  const found = new Map<string, Material>();
  for (let offset = 0; offset < ids.length; offset += 80) {
    const {items} = await get<Page<Material>>(catalog, {selected: ids.slice(offset, offset + 80).join(','), limit: 80});
    for (const item of items) {found.set(item.id, item);}
  }
  return rows.map((row): Track => {
    const item = row.id && found.get(row.id);
    if (!item) {return {...row, stage: 'failed', info: 'The material is no longer available.'};}
    if (item.status === 'processing') {return {...row, progress: item.progress, info: item.step?.replaceAll('_', ' ')};}
    return {...row, stage: item.status === 'ready' ? 'done' : 'failed',
      info: item.status === 'attention' ? 'Needs a look' : undefined};
  });
}

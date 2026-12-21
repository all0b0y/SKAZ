import { api, get, invalidate, report, send, toast } from '../core';
import type { KbAddLink, KbLinkInfo, KbMaterialAdded, KbMaterialSummary, KbSpeechMaterial, MaterialIntakeBatch, TrustedMaterialSelection } from '../types';
import { plural } from '../reference/core';
import type { TAG } from './reference';
import { changed } from './actions';
import type { Named } from './actions';
import { INBOX, catalog, stageLabel } from './catalog';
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
  wiki?: boolean;
  checkFailure?: 'duplicate' | 'link';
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
  stage: 'waiting' | 'saving' | 'reading' | 'done' | 'failed' | 'duplicate' | 'review' | 'rejected';
  folderId?: string;
  jobId?: string;
  missing?: boolean;
  retry?: () => void;
  cancel?: () => void;
  info?: string;
  progress?: number | null;
};
type Options = {folderId: string; folder: string; toWiki: boolean | null; language: string | null; chatId?: string};
const key = () => crypto.randomUUID();
let libraryGeneration=0;
window.addEventListener('paper:library-changed',()=>{libraryGeneration++;});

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
  if (/^https?:\/\//i.test(text) && !/\s/.test(text) && !isLinks(text)) {
    return [{key:key(),name:'Link',kind:'link',keep:'',error:'Enter a valid web address.'}];
  }
  if (isLinks(text)) {return text.split(/\s+/).map(link => {
    const item = {key: key(), kind: 'link' as const, name: link.replace(/^https?:\/\//i, ''), link};
    try {
      const url = new URL(link);
      if (url.username || url.password || link.length > 4096) {throw new Error();}
      const speech = /(^|\.)(youtu\.be|youtube\.com|vk\.com|vkvideo\.ru|rutube\.ru|vimeo\.com)$/i.test(url.hostname);
      const media = /\.(mp4|mov|m4v|webm|mkv|mp3|m4a|wav|ogg|flac|aac|opus)$/i.test(url.pathname);
      if (/\.pdf$/i.test(url.pathname)) {return {...item,keep:'the PDF, its text and figures'};}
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
  const {folderId, language} = options;
  const toWiki=item.wiki ?? options.toWiki;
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
      try {
        await send('POST','/kb/materials/'+encodeURIComponent(value.material.id)+'/ingest');
      } catch (error) {
        report(error);
        return {...value, material:{...value.material,wiki_state:'failed'}};
      }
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
  const generation=libraryGeneration;
  const refs = new Map<string, Named>();
  const waiting = new Set<string>();
  const row = (item: Input, stage: Track['stage']): Track =>
    ({key: item.key, name: item.name, folder: options.folder, folderId:options.folderId,stage});
  function added(item: Input, m: KbMaterialSummary | KbSpeechMaterial, duplicate?: boolean, issue?: string | null) {
    const id = 'id' in m ? m.id : m.material_id;
    const wiki = 'wiki_state' in m ? m.wiki_state : undefined;
    const active = wiki==='queued' || wiki==='processing' || ((item.wiki??options.toWiki) && wiki!=='in_wiki');
    // Import responses omit OCR issues. The compact catalog projection is
    // authoritative for images, scanned pages and slides rendered as PDF.
    const checkText = m.kind==='pdf'||m.kind==='book'||m.kind==='image';
    const stage = duplicate ? 'duplicate' : issue || m.status==='failed' ? 'failed' :
      wiki==='failed' || wiki==='paused' ? 'review' : m.status==='ready' && !active && !checkText ? 'done' : 'reading';
    const info = issue || (wiki==='failed'?'Wiki failed':wiki==='paused'?'Wiki paused':
      m.status==='ready' && active ? 'Updating Wiki' : checkText ? 'Checking extracted text' : undefined);
    track({...row(item, stage), id, name: m.title, info});
    if (!issue && m.status !== 'failed') {refs.set(id, {id, title: m.title});}
  }
  function retry(item:Input) {
    let used=false;
    return ()=>{
      if (used || generation!==libraryGeneration) {return;}
      used=true;
      void importItems([item],options).catch(report);
    };
  }
  const accepted:Array<Input>=[];
  for (const item of items) {
    if (item.error) {track({...row(item,'rejected'),info:item.error});continue;}
    if (item.duplicate) {track({...row(item,'duplicate'),id:item.duplicate});continue;}
    accepted.push(item);
    waiting.add(item.key);
    track({...row(item,'waiting'),cancel:()=>{
      if (generation!==libraryGeneration || !waiting.delete(item.key)) {return;}
      track({...row(item,'rejected'),info:'Cancelled',retry:retry(item)});
    }});
  }
  let refreshed = -Infinity;
  for (const [index, item] of accepted.entries()) {
    if (generation!==libraryGeneration) {return;}
    if (!waiting.delete(item.key)) {continue;}
    track({...row(item,'saving'),info:item.file?'Reading file':'Saving'});
    try {
      const result = await commit(item, options);
      if (generation!==libraryGeneration) {return;}
      if ('material' in result) {
        added(item, result.material, result.already_in_library, result.failure_reason);
        if (result.video) {added({...item, key: key()}, result.video, result.video_already_in_library);}
        if (result.video_failure_reason) {
          track({...row({...item,key:key()},'failed'),name:item.name+' · Transcript',info:result.video_failure_reason});
        }
      } else {
        added(item, result, result.already_in_library, result.error);
      }
    } catch (error) {
      if (generation!==libraryGeneration) {return;}
      const info = error instanceof Error ? error.message : 'Couldn’t add this material.';
      track({...row(item, 'failed'), info, retry:item.file?undefined:retry(item)});
      toast(info, 'error');
    }
    if (index + 1 < accepted.length && performance.now() - refreshed > 750) {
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
  await importItems(items, {folderId: INBOX, folder: 'Inbox', language: null, toWiki: null, chatId});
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
    if (!item) {return {...row, id:undefined,missing:true,stage: 'failed', info: 'The material is no longer available.'};}
    const next={...row, jobId:item.job_id??undefined,progress:item.progress};
    if (item.status==='processing') {return {...next,info:stageLabel(item)};}
    const stage=item.status==='failed'?'failed':item.status==='attention'||item.issue?'review':'done';
    return {...next,stage,info:stage==='done'?undefined:stageLabel(item)};
  });
}

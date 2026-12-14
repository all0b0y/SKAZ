import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import type { KbPlayback } from '../frontend/src/api/kb/types.gen';

type Handle = { port: number; token: string };
type MediaSource = Pick<KbPlayback, 'kind' | 'path' | 'file_state' | 'url'>;
type ResolveMedia = (id: string) => Promise<MediaSource | null>;

const MEDIA_ID = /^mat-[a-zA-Z0-9-]{1,128}$/;
const mime = new Map(Object.entries({
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', aac: 'audio/aac', aiff: 'audio/aiff',
  amr: 'audio/amr', asf: 'audio/x-ms-asf', flac: 'audio/flac', m4a: 'audio/mp4',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav',
}));

/** A URL names only an imported material. Resolve it again for every seek, including after deletion. */
export async function mediaFile(handle: Handle | null, id: unknown): Promise<MediaSource | null> {
  if (!handle || typeof id !== 'string' || !MEDIA_ID.test(id)) { return null; }
  try {
    const response = await fetch('http://127.0.0.1:' + handle.port + '/kb/materials/' + id + '/playback', {
      headers: { Authorization: 'Bearer ' + handle.token }, redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) { return null; }
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || !('kind' in data) || data.kind !== 'file'
        || !('path' in data) || typeof data.path !== 'string' || !isAbsolute(data.path)
        || !('file_state' in data) || (data.file_state !== 'found' && data.file_state !== 'moved')) { return null; }
    return {
      kind: data.kind, path: data.path, file_state: data.file_state,
      url: 'url' in data && typeof data.url === 'string' ? data.url : null,
    };
  } catch { return null; }
}

function parseRange(range: string | null, size: number) {
  if (!range) { return { start: 0, end: size - 1 }; }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) { return null; }
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

function missing() {
  return new Response(null, { status: 404 });
}

export async function serveMedia(request: Request, resolve: ResolveMedia): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const url = new URL(request.url);
  const id = url.pathname.slice(1);
  if (url.protocol !== 'skaz-media:' || url.host !== 'library' || !MEDIA_ID.test(id)) { return missing(); }
  const file = await resolve(id);
  if (!file?.path || !isAbsolute(file.path) || file.kind !== 'file' || file.file_state !== 'found'
      || file.url !== request.url) { return missing(); }
  const type = mime.get(extname(file.path).slice(1).toLowerCase());
  if (!type) { return missing(); }
  let descriptor;
  try {
    if (await realpath(file.path) !== file.path) { return missing(); }
    descriptor = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await descriptor.stat({ bigint: true });
    if (!stat.isFile() || stat.size <= 0n || String(stat.size) !== url.searchParams.get('size')
        || String(stat.mtimeNs) !== url.searchParams.get('mtime')) { return missing(); }
    const size = Number(stat.size);
    const range = request.headers.get('Range');
    const span = parseRange(range, size);
    if (!span) { return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } }); }
    const { start, end } = span;
    const headers = new Headers({
      'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), 'Content-Type': type,
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'",
    });
    if (range) { headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size); }
    const init = { status: range ? 206 : 200, headers };
    if (request.method === 'HEAD') { return new Response(null, init); }
    const stream = descriptor.createReadStream({ start, end, autoClose: true, signal: request.signal });
    descriptor = undefined; // The stream owns the descriptor through completion or cancellation.
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, init);
  } catch {
    return missing();
  } finally {
    await descriptor?.close();
  }
}

// @vitest-environment node
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { KbPlayback } from '../frontend/src/api/kb/types.gen';
import { serveMedia } from './mediaProtocol';

it('[feature:media.video] streams only a current import with bounded, open and suffix byte ranges', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'skaz-media-'));
  try {
    const path = join(await realpath(directory), 'lecture.mp4');
    await writeFile(path, '0123456789');
    const info = await stat(path, { bigint: true });
    const url = 'skaz-media://library/mat-1?size=10&mtime=' + info.mtimeNs;
    const file: KbPlayback = { kind: 'file', path, url, file_state: 'found', duration_ms: null,
      stills: 'not_allowed', chapters: [] };
    const resolve = vi.fn(async (id: string) => id === 'mat-1' ? file : null);
    for (const [range, expected, content] of [['1-3', '123', '1-3'], ['7-', '789', '7-9'], ['-2', '89', '8-9']] as const) {
      const r = await serveMedia(new Request(url, { headers: { Range: 'bytes=' + range } }), resolve);
      expect(r.status).toBe(206);
      expect(r.headers.get('Content-Range')).toBe('bytes ' + content + '/10');
      expect(await r.text()).toBe(expected);
    }
    expect((await serveMedia(new Request(url, { method: 'HEAD' }), resolve)).headers.get('Content-Length')).toBe('10');
    expect(await (await serveMedia(new Request(url), resolve)).text()).toBe('0123456789');
    for (const range of ['bytes=10-12', 'bytes=3-1', 'bytes=-0', 'bytes=1-3,7-9']) {
      expect((await serveMedia(new Request(url, { headers: { Range: range } }), resolve)).status).toBe(416);
    }
    expect((await serveMedia(new Request(url, { method: 'PUT' }), resolve)).status).toBe(405);
    for (const invalid of [url.replace('mat-1', 'mat-2'), url.replace('mat-1', 'mat-x%2Ffile'), url + '&path=/tmp']) {
      expect((await serveMedia(new Request(invalid), resolve)).status).toBe(404);
    }
    await writeFile(path, 'replaced');
    expect((await serveMedia(new Request(url), resolve)).status).toBe(404);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

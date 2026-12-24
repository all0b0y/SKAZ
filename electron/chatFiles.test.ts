import { describe, expect, it, vi } from 'vitest';
import { chatFileHandlers, MAX_PASTED_BYTES } from './chatFiles';

const id = 'file-' + 'a'.repeat(32);
const reply = (body: unknown, status = 201) => new Response(JSON.stringify(body), { status });

function setup(answer: () => Response) {
  const request = vi.fn<typeof fetch>(async () => answer());
  return { request, files: chatFileHandlers({ handle: () => ({ port: 5432, token: 'run-token' }), fetch: request }) };
}

describe('chat files', () => {
  it('sends the path of a dropped file and the bytes of a pasted one', async () => {
    const file = { id, name: 'Фото.jpg', size: 3, kind: 'picture' };
    const { files, request } = setup(() => reply(file));
    expect(await files.add({ path: '/Users/me/Фото.jpg', name: 'Фото.jpg' })).toEqual({ ok: true, file });
    expect(await files.add({ bytes: new Uint8Array([1, 2, 3]), name: String.raw`a/b\c.png` })).toEqual({ ok: true, file });
    const bodies = request.mock.calls.map(([url, init]) => {
      expect(url).toBe('http://127.0.0.1:5432/kb/internal/bb/files');
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer run-token' });
      return JSON.parse(String(init?.body)) as unknown;
    });
    expect(bodies).toEqual([{ name: 'Фото.jpg', path: '/Users/me/Фото.jpg' }, { name: 'a b c.png', data: 'AQID' }]);
  });

  it('keeps the reason of a refused file and never calls the service for a broken request', async () => {
    const { files, request } = setup(() => reply({ detail: 'This picture is damaged and can\'t be opened.' }, 422));
    expect(await files.add({ path: '/x.png', name: 'x.png' })).toEqual({ ok: false, detail: 'This picture is damaged and can\'t be opened.' });
    request.mockClear();
    for (const broken of [null, {}, { name: 'x' }, { path: '/x', name: '' }, { path: '/x', bytes: new Uint8Array([1]), name: 'x' },
      { bytes: new Uint8Array(), name: 'x' }, { bytes: new Uint8Array(MAX_PASTED_BYTES + 1), name: 'x' }]) {
      expect(await files.add(broken)).toMatchObject({ ok: false });
    }
    expect(await files.picture('../secret')).toBeNull();
    expect(await files.save('material')).toMatchObject({ ok: false });
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses an unexpected answer', async () => {
    const { files } = setup(() => reply({ id: '../../x', name: 'x', size: 1, kind: 'picture' }));
    expect(await files.add({ path: '/x.png', name: 'x.png' })).toEqual({ ok: false, detail: 'This file could not be read.' });
  });

  it('saves to the library only on request', async () => {
    const { files, request } = setup(() => reply({ id: 'mat-1', name: 'Заметка' }));
    expect(await files.save(id)).toEqual({ ok: true, id: 'mat-1', title: 'Заметка' });
    expect(request.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:5432/kb/internal/bb/files/${id}/save`);
  });
});

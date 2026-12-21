import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveMcpFile } from './artifacts';

const showSaveDialog = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ dialog: { showSaveDialog } }));

const route = '/kb/internal/bb/product/chat-http/perm-1/files/file-123456789abc';
const name = 'Данные QA.bin';
const data = Buffer.from([0, 1, 2, 127, 255]);
const info = { name, size: data.length };
const original = { ...info, data: data.toString('base64') };
let folder = '';

beforeEach(async () => { folder = await mkdtemp(path.join(tmpdir(), 'skaz-mcp-files-')); });
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('Connected app originals', () => {
  it('asks before reading bytes and saves exactly the selected file in the selected place', async () => {
    const destination = path.join(folder, 'Chosen result.bin');
    const request = vi.fn().mockResolvedValueOnce(info).mockResolvedValueOnce(original);
    showSaveDialog.mockImplementationOnce(async () => {
      expect(request).toHaveBeenCalledExactlyOnceWith('GET', route + '?metadata=true');
      return { canceled: false, filePath: destination };
    });
    await saveMcpFile({ request }, route, vi.fn());
    expect(showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: name }));
    expect(request).toHaveBeenLastCalledWith('GET', route);
    expect(await readdir(folder)).toEqual(['Chosen result.bin']);
    expect(await readFile(destination)).toEqual(data);
  });

  it('does not fetch bytes after cancellation and never writes stale or mismatched data', async () => {
    const destination = path.join(folder, name);
    const request = vi.fn().mockResolvedValueOnce(info);
    showSaveDialog.mockResolvedValueOnce({ canceled: true });
    await saveMcpFile({ request }, route, vi.fn());
    expect(request).toHaveBeenCalledTimes(1);
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: destination });
    for (const value of [null, { ...original, size: 100 }, { ...original, name: '../file' }]) {
      request.mockResolvedValueOnce(info).mockResolvedValueOnce(value);
      await expect(saveMcpFile({ request }, route, vi.fn())).rejects.toThrow();
    }
    request.mockRejectedValueOnce({ status: 404 });
    await expect(saveMcpFile({ request }, route, vi.fn())).rejects.toThrow('expired');
    expect(await readdir(folder)).toEqual([]);
  });
});

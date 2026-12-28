import { StrictMode } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { KbFilePart } from '../../api/kb/types.gen';
import { createServices, KbServicesProvider } from '../state/context';
import { createFakeBridge } from '../test/fakeBridge';
import { ResultFile } from './ResultFile';

const create = vi.fn(() => 'blob:result');
const revoke = vi.fn();
// jsdom lacks the native dialog lifecycle used in Chromium.
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  afterAll(() => {
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  });
}
beforeEach(() => {
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = create;
    static override revokeObjectURL = revoke;
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

function show(name: string, mime_type: string, data: string, size = atob(data).length) {
  const file: KbFilePart = { type: 'file', id: 'f1', name, mime_type, size };
  const services = createServices(createFakeBridge().bridge, null, { capture: null });
  const call = vi.spyOn(services.client, 'call').mockResolvedValue({ ...file, data });
  const view = render(<StrictMode><KbServicesProvider services={services}>
    <ResultFile file={file} chatId="c1" messageId="m1" />
  </KbServicesProvider></StrictMode>);
  const row = screen.getByRole('group', { name: 'Result file' });
  return { row, call, user: userEvent.setup(), ...view };
}

it('opens a real CSV as a table with quoted cells and the remaining row count', async () => {
  const csv = 'weight,value\r\n"w,0","a ""quote"""\r\n' + Array.from({ length: 10 }, (_, i) => `w${i + 1},${i}\r\n`).join('');
  const { row, user, call } = show('weights.csv', 'text/csv; charset=utf-8', btoa(csv));
  expect(row.querySelector('.rf53__tile b')).toHaveTextContent('csv');
  expect(row).toHaveTextContent(`Table · ${csv.length} B`);
  expect(call).not.toHaveBeenCalled();
  await user.click(within(row).getByRole('button', { name: 'Preview' }));
  const dialog = await screen.findByRole('dialog', { name: 'weights.csv' });
  expect(dialog).toHaveClass('rf53-dlg');
  expect(within(dialog).getByRole('columnheader', { name: 'weight' })).toBeInTheDocument();
  expect(within(dialog).getByRole('cell', { name: 'w,0' })).toBeInTheDocument();
  expect(within(dialog).getByRole('cell', { name: 'a "quote"' })).toBeInTheDocument();
  expect(within(dialog).getByText('2 more rows')).toBeInTheDocument();
  const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  await user.click(within(dialog).getByRole('button', { name: 'Download' }));
  expect(save).toHaveBeenCalledOnce();
  expect(call).toHaveBeenCalledOnce();
  await user.click(within(dialog).getByRole('button', { name: 'Close' }));
  expect(dialog).not.toBeInTheDocument();
});

it('shares the verified thumbnail bytes with preview and releases the URL on unmount', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n08AAAAASUVORK5CYII=';
  const { row, call, user, unmount } = show('curve.png', 'image/png', png);
  await waitFor(() => expect(row.querySelector('.rf53__thumb img')).toHaveAttribute('src', 'blob:result'));
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/png', size: atob(png).length }));
  await user.click(within(row).getByRole('button', { name: 'Preview' }));
  expect(await screen.findByRole('img', { name: 'curve.png' })).toHaveAttribute('src', 'blob:result');
  expect(call).toHaveBeenCalledOnce();
  unmount();
  expect(revoke).toHaveBeenCalledWith('blob:result');
});

it('does not fetch thumbnails above 2 MB and refuses mismatched bytes on demand', async () => {
  const { row, user, call } = show('large.png', 'image/png', 'AA==', 2 * 1024 ** 2 + 1);
  expect(row).toHaveTextContent('Image · 2 MB');
  expect(call).not.toHaveBeenCalled();
  await user.click(within(row).getByRole('button', { name: 'Preview' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The original file is unavailable.');
  expect(create).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps a binary result download-only and rounds the size in KB', () => {
  const { row } = show('test.bin', 'application/octet-stream', 'AA==', 1229);
  expect(row).toHaveTextContent('File · 1.2 KB');
  expect(within(row).queryByRole('button', { name: 'Preview' })).toBeNull();
  expect(within(row).getByRole('button', { name: 'Download' })).toBeEnabled();
});

it.each([
  ['notes.md', 'text/markdown', 'Text'],
  ['items.json', 'application/json', 'Data'],
  ['dates.ics', 'text/calendar', 'Calendar'],
])('keeps %s as a literal text preview', async (name, mime, kind) => {
  const body = '<b>file</b>';
  const { row, user } = show(name, mime, btoa(body));
  expect(row).toHaveTextContent(`${kind} · 11 B`);
  await user.click(within(row).getByRole('button', { name: 'Preview' }));
  const dialog = await screen.findByRole('dialog', { name });
  expect(dialog.querySelector('pre')).toHaveTextContent(body);
  expect(dialog.querySelector('pre b')).toBeNull();
  expect(within(dialog).getByRole('button', { name: 'Download' })).toHaveFocus();
});

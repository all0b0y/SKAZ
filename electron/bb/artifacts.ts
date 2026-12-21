import { dialog } from 'electron';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BbBackend } from './backend';
import { record } from './capabilityValues';

const LIMIT = 8 * 1024 * 1024;

export interface ArtifactBinding {
  chat_id: string;
  thread_id: string;
  project_id: string;
  host_id: string;
  provider_id: string;
}

export async function saveWorkspaceArtifact(
  backend: BbBackend, binding: ArtifactBinding, workspace: string, assertActive: () => void,
): Promise<void> {
  assertActive();
  const file = await dialog.showOpenDialog({
    title: 'Choose the result to save',
    defaultPath: workspace,
    properties: ['openFile', 'dontAddToRecent'],
  });
  if (file.canceled) { return; }
  const source = file.filePaths[0];
  if (!source) { return; }
  const relative = path.relative(workspace, source);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Choose a file inside this chat’s Agent Workspace.');
  }

  assertActive();
  const reply = record(await backend.request('POST', '/kb/internal/bb/artifacts/read', {
    ...binding, workspace, relative_path: relative.split(path.sep).join('/'),
  }));
  const encoded = reply?.data;
  if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(LIMIT / 3)
    || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) {
    throw new Error('The workspace file could not be read.');
  }
  const contents = Buffer.from(encoded, 'base64');
  if (contents.length > LIMIT || contents.length !== reply?.size) { throw new Error('The workspace file changed.'); }

  assertActive();
  const target = await dialog.showSaveDialog({
    title: 'Save workspace result', defaultPath: path.basename(source),
    properties: ['dontAddToRecent', 'showOverwriteConfirmation'],
  });
  if (target.canceled || !target.filePath) { return; }
  assertActive();
  await atomicSave(target.filePath, contents, assertActive);
}

export async function saveMcpFile(backend: BbBackend, route: string, assertActive: () => void): Promise<void> {
  const read = async (suffix = '') => {
    assertActive();
    try { return record(await backend.request('GET', route + suffix)); }
    catch (error) {
      if (record(error)?.status === 404) { throw new Error('The original file expired or is no longer available.', { cause: error }); }
      if (record(error)?.status === 409) { throw new Error('Reopen the active chat before saving this file.', { cause: error }); }
      throw error;
    }
  };
  const info = await read('?metadata=true');
  const name = info?.name;
  if (typeof name !== 'string' || !name || name.length > 512 || name !== path.basename(name)
    || /[\p{Cc}\p{Cf}\\]/u.test(name) || name.startsWith('.')) {
    throw new Error('The original file has expired or is unavailable.');
  }
  assertActive();
  const target = await dialog.showSaveDialog({
    title: 'Save original from the connected app', defaultPath: name,
    properties: ['dontAddToRecent', 'showOverwriteConfirmation'],
  });
  if (target.canceled || !target.filePath) { return; }
  const file = await read();
  const encoded = file?.data;
  if (file?.name !== name || file.size !== info?.size || typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(LIMIT / 3)
    || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) {
    throw new Error('The original file is unavailable.');
  }
  const contents = Buffer.from(encoded, 'base64');
  if (contents.length > LIMIT || contents.length !== file.size) { throw new Error('Invalid file size.'); }
  assertActive();
  await atomicSave(target.filePath, contents, assertActive);
}

async function atomicSave(destination: string, contents: Buffer, assertActive: () => void): Promise<void> {
  const staging = await mkdtemp(path.join(path.dirname(destination), '.skaz-save-'));
  try {
    const temporary = path.join(staging, 'result');
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    assertActive();
    await rename(temporary, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

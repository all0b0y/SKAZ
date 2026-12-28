import { execFile } from 'node:child_process';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { KbMaterial } from '../src/types';
import { environment, python, root } from './desktop';
import { expect, test as base } from './fixture';

// Register a failed import as in perf/reader_seed.py, but move the tiny WAV
// aside before Electron starts. Retry cannot reach a recognizer or the network.
const seed = String.raw`
import sys, tempfile, wave
from pathlib import Path
from skaz import repository
from skaz.db import Database
from skaz.import_store import ImportSource, ImportStore, digest_file
from skaz.knowledge.markdown.source import Origin
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.speech.carriers import CarrierRepository

base = Path(sys.argv[1]).resolve(strict=True)
if not base.is_relative_to(Path(tempfile.gettempdir()).resolve()) or not base.name.startswith("skaz-paper-"):
    raise ValueError("Expected disposable userData.")
docs = base / "Documents"
if docs.is_symlink() or (base / "data").is_symlink():
    raise ValueError("Expected profile directories.")
kb = KnowledgeService(base / "data", documents_dir=docs, documents_sandbox=docs)
try:
    kb.start()
    if kb.require().root.resolve() != docs / "SKAZ":
        raise ValueError("Unexpected library directory.")
    folder = kb.create_folder("Recovery folder").id
    title = "Offline missing audio"
    reason = "The audio file was moved before import."
    path = docs / "unavailable.wav"
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, 8000, 0, "NONE", ""))
        stream.writeframes(bytes(1600))
    info = path.stat()
    source = ImportSource(str(path), path.name, info.st_size, info.st_mtime_ns, digest_file(path))
    path.rename(docs / "moved.wav")
    db = Database(kb.data_dir / "skaz.sqlite3")
    try:
        sid = repository.create_session(db, title).id
        store = ImportStore(db)
        store.create(sid, source=source, model="local-whisper/tiny", translate=False,
                     translation_target_language="en", used_languages=None, declared_duration_ms=100)
        store.mark_failed(sid, error=reason)
    finally:
        db.close()
    origin = Origin(type="file", file_name=path.name, session_id=sid, sha256=source.sha256,
                    size_bytes=source.size_bytes)
    mid = kb.create_material(folder, title, "audio", [], status="failed", origin=origin).manifest.id
    carriers = CarrierRepository(kb.db)
    carriers.add(mid, sid, "audio")
    carriers.set_error(mid, reason)
    kb.create_material(folder, "Offline failed document", "pdf", [], status="failed",
                       origin=Origin(type="file", file_name="unavailable.pdf"))
finally:
    kb.close()
`;

const test = base.extend({
  dir: async ({dir}, provide) => {
    await promisify(execFile)(python, ['-c', seed, dir], {cwd:root, env:environment(dir)});
    await provide(dir);
  },
});

test('failed reader retries a moved import, reveals the original, replaces or removes only after confirmation', async ({app, page, dir}) => {
  // Keep the real IPC handlers and backend path checks. Only the native
  // picker and Finder window are intercepted in this disposable process.
  await app.evaluate(({dialog, shell}) => {
    shell.showItemInFolder = file => { Object.assign(globalThis, {paperRevealed:file}); };
    dialog.showOpenDialog = async () => {
      Object.assign(globalThis, {paperPickerCancelled:true});
      return {canceled:true, filePaths:[]};
    };
  });
  const revealed = () => app.evaluate(() => {
    const file: unknown = Object.getOwnPropertyDescriptor(globalThis, 'paperRevealed')?.value;
    return typeof file === 'string' ? file : '';
  });
  const title = 'Offline missing audio';
  const row = page.locator('.mt-row').filter({hasText:title});
  const failed = page.locator('.rdr-failed');
  const about = page.getByRole('button', {name:'About this material'});
  const info = page.getByRole('dialog', {name:'About this material'});
  const intake = page.getByRole('dialog', {name:'Add material'});
  const removal = page.getByRole('dialog', {name:'Remove material', exact:true});
  const retry = failed.getByRole('button', {name:'Try again'});
  const remove = failed.getByRole('button', {name:'Remove'});
  const original = info.getByRole('button', {name:'Open the original'});
  await page.locator('[data-rail=materials]').click();
  const id = await row.getAttribute('data-id');
  if (!id) {throw new Error('Missing audio material id');}
  const read = () => page.evaluate(async materialId => {
    const result = await window.skaz.request<KbMaterial>({method:'GET', path:'/kb/materials/' + materialId});
    return result.ok ? result.data : result.status;
  }, id);
  await row.press('Control+Enter');
  await expect(failed).toContainText('The audio file was moved before import.');
  await about.click();
  await expect(info).toContainText('Kept in SKAZ');
  await expect(info).toContainText('unavailable.wav');
  await original.click();
  await expect(info).toBeHidden();
  const documents = join(dir, 'Documents');
  await expect.poll(revealed).toBe(join(documents, 'SKAZ', 'Materials', 'Recovery folder', title, title + '.md'));

  await failed.getByRole('button', {name:'Add the file instead'}).click();
  await intake.getByRole('button', {name:'Choose files…'}).click();
  await expect.poll(() => app.evaluate(() => 'paperPickerCancelled' in globalThis)).toBe(true);
  await expect(intake.getByRole('button', {name:'Add', exact:true})).toBeDisabled();
  const draft = intake.getByLabel('Link or any text');
  await draft.fill('A replacement draft that will be discarded.');
  await draft.press('Enter');
  await expect(intake.getByLabel('Folder', {exact:true})).toContainText('Recovery folder');
  await intake.getByRole('button', {name:'Cancel'}).click();
  await expect(intake).toBeHidden();
  await remove.click();
  await expect(removal).toContainText('Remove «' + title + '»?');
  await expect(removal).toContainText('0 Wiki pages removed · 0 updated · 0 user notes kept');
  await expect(removal).toContainText('0 claims removed · 0 connections removed');
  await removal.getByRole('button', {name:'Cancel'}).click();
  await expect(removal).toBeHidden();
  expect(await read()).toMatchObject({id, title, status:'failed', can_retry:true});

  await retry.click();
  await expect(failed).toContainText(/media tool|no decodable audio/i, {timeout:20_000});
  expect(await read()).toMatchObject({id, status:'failed', can_retry:true});
  // Restore the exact file only after the local attempt has ended.
  const file = join(documents, 'unavailable.wav');
  await rename(join(documents, 'moved.wav'), file);
  await about.click();
  await original.click();
  await expect.poll(revealed).toBe(file);
  await remove.click();
  await removal.getByRole('button', {name:'Remove', exact:true}).click();
  await expect(removal).toBeHidden();
  await expect(page.locator('.mt-row')).toHaveCount(1);
  await expect(row).toHaveCount(0);
  expect(await read()).toBe(404);

  await page.locator('.mt-row').filter({hasText:'Offline failed document'}).press('Control+Enter');
  await about.click();
  await expect(info).toContainText('unavailable.pdf');
  await expect(original).toHaveCount(0);
  await page.keyboard.press('Escape');
  await retry.click();
  await expect(intake).toBeVisible();
  await intake.getByRole('button', {name:'Cancel'}).click();
  await expect(page.locator('.rdr-title')).toHaveText('Offline failed document');
});

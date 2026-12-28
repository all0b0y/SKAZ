import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { environment, python, root } from './desktop';
import { expect, test as base } from './fixture';
import type { KbJob } from '../src/types';

// A uniform blank page gets an explicit diagnosis. Two grey panels are
// non-blank, yet have no glyphs for a local OCR engine to recover.
// The old page-only presentation exercises the same fallback without allocating
// a 64 MiB preview or invoking an Office converter.
const seed = String.raw`
import sys, tempfile
from pathlib import Path
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.service import SourceService
sys.path.insert(0, "backend/tests/knowledge")
from pdf_fixtures import line, make_pdf

base = Path(sys.argv[1]).resolve(strict=True)
if not base.is_relative_to(Path(tempfile.gettempdir()).resolve()) or not base.name.startswith("skaz-paper-"):
    raise ValueError("Expected a disposable profile.")
docs = base / "Documents"
kb = KnowledgeService(base / "data", documents_dir=docs, documents_sandbox=docs)
try:
    kb.start()
    if kb.require().root.resolve() != docs / "SKAZ":
        raise ValueError("Unexpected library directory.")
    source = SourceService(kb)
    blank = b"q 612 0 0 792 0 0 cm /Im1 Do Q\n"
    scan = blank + b"q 0.2 g 0 0 306 792 re f Q\n"
    for title, pages in [
        ("Offline empty scan", [blank]),
        ("Offline unreadable scan", [scan]),
        ("Offline mixed pages", [line("The first passage is searchable.", 716), scan, scan]),
    ]:
        path = docs / (title + ".pdf")
        path.write_bytes(make_pdf(pages, image=True))
        source.add_file(path, INBOX_ID, title, to_wiki=False)
    kb.create_material(INBOX_ID, "Offline page deck", "pdf",
        [FragmentInput("First slide passage", page=1), FragmentInput("Second slide passage", page=2)],
        origin=Origin(type="file", file_name="page-deck.pptx"))
finally:
    kb.close()
`;

const test = base.extend({
  dir: async ({dir}, provide) => {
    await promisify(execFile)(python, ['-c', seed, dir], {cwd:root, env:environment(dir)});
    await provide(dir);
  },
});

test('reader offers local recognition explicitly and keeps existing text after an empty scan', async ({page}) => {
  const jobs = () => page.evaluate(async () => {
    const result = await window.skaz.request<Array<KbJob>>({ method:'GET', path:'/kb/jobs' });
    if (!result.ok) {throw new Error(result.detail);}
    return result.data.filter(job => job.kind === 'corrections');
  });
  const open = (title: string) => page.locator('.mt-row').filter({ hasText:title }).press('Control+Enter');
  await page.locator('[data-rail=materials]').click();
  await expect(page.locator('.mt-row').filter({hasText:'Offline mixed pages'})).toContainText('3 pp.');
  await open('Offline empty scan');
  await page.getByRole('button', {name:'About this material'}).click();
  const info = page.getByRole('dialog', { name:'About this material' });
  await expect(info).toContainText('Kept in SKAZ');
  await expect(info).toContainText('Offline empty scan.pdf');
  await expect(info).toContainText('material.html');
  await page.keyboard.press('Escape');
  await expect(info).toBeHidden();
  const read = page.getByRole('button', { name:'Read text', exact:true });
  await expect(page.locator('.rdr-failed')).toContainText('The scanned pages are blank.');
  await expect(read).toHaveCount(0);
  await page.getByRole('button', {name:'All materials', exact:true}).click();
  await open('Offline unreadable scan');
  await expect(read).toBeEnabled();
  await expect(page.locator('.rdr-failed [data-gap]')).toContainText('Page 1');
  await page.getByRole('button', {name:'All materials', exact:true}).click();
  await open('Offline mixed pages');
  const gap = page.locator('.r50p__sheet [data-gap]');
  await expect(gap).toContainText('Pages 2–3');
  await expect(gap.locator('.rdr-gap__pg')).toHaveCount(2);
  const pages = gap.getByLabel('Pages to read');
  await expect(pages).toHaveValue('0');
  await pages.selectOption('3');
  await expect(gap).toContainText('Page 3 · Incomplete text');
  await pages.selectOption('0');
  await expect(gap).toContainText('Pages 2–3 · Incomplete text');
  await expect(page.locator('[data-fragment]').first()).toContainText('The first passage is searchable.');
  expect(await jobs()).toHaveLength(0);
  await read.click();
  await expect(gap.getByRole('alert')).toContainText(/No readable text|local text recognition|Text recognition was uncertain|Local OCR could not load/i, { timeout:45_000 });
  await expect(read).toBeEnabled();
  const submitted = await jobs();
  expect(submitted).toHaveLength(1);
  expect(submitted[0]?.state).toBe('failed');
  expect(submitted[0]?.material_id).toBe(await page.locator('.r50--paper').getAttribute('data-id'));
  await expect(page.locator('[data-fragment]').first()).toContainText('The first passage is searchable.');
  await page.getByRole('button', {name:'All materials', exact:true}).click();
  await open('Offline page deck');
  await expect(page.getByRole('toolbar', {name:'Reader tools'})).toBeVisible();
  await page.getByRole('tab', {name:'Outline'}).click();
  await page.getByRole('button', {name:'Page 2', exact:true}).click();
  await expect(page.locator('[data-page="p. 2"] [data-fragment]')).toHaveText('Second slide passage');
  await expect(read).toHaveCount(0);
});

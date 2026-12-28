import { execFile } from 'node:child_process';
import { readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ElectronApplication, Locator, Page } from 'playwright';
import { showInput } from '../perf/reader';
import type { KbAnnotations, KbDraftJob, KbMaterialAdded, KbNoteDraft } from '../src/types';
import { environment, python, root } from './desktop';
import { expect, readerTest, test } from './fixture';

declare global {
  var paperDraftFinish: (() => void) | undefined;
}

// Keep the selection inside a single indexed passage, even if a line wraps.
async function selectText(node: Locator) {
  await node.scrollIntoViewIfNeeded();
  await node.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    el.dispatchEvent(new MouseEvent('mouseup', {bubbles:true}));
  });
}

// Intercept the generation job in this Electron process before Create note
// can reach a provider. The annotation and the final wiki page use the real API.
async function offlineDraft(app: ElectronApplication, material: string, draft: KbNoteDraft) {
  await app.evaluate((_electron, {material, draft}) => {
    const local = globalThis.fetch;
    const path = '/kb/materials/' + material + '/note-drafts';
    const job = {id:'draft-offline', state:'running', draft:null, error:null} satisfies KbDraftJob;
    const calls: Array<string> = [];
    // Let the test inspect the writing state before resolving the first poll.
    const finished = new Promise<void>(finish => {
      Object.assign(globalThis, {paperDraftCalls:calls, paperDraftFinish:finish});
    });
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {throw new Error('Offline library only');}
      if (!url.pathname.includes('/note-drafts')) {return local(input, init);}
      const method = init?.method ?? 'GET';
      calls.push(method);
      if (method === 'POST' && url.pathname === path) {return Response.json(job, {status:202});}
      if (url.pathname !== path + '/' + job.id) {throw new Error('Unexpected draft job');}
      if (method === 'GET') {
        await finished;
        return Response.json({...job, state:'done', draft} satisfies KbDraftJob);
      }
      if (method === 'DELETE') {return Response.json({discarded:true});}
      throw new Error('Unexpected draft operation');
    };
  }, {material, draft});
  return () => app.evaluate(() => {
    const host:object = globalThis;
    if (!('paperDraftCalls' in host) || !Array.isArray(host.paperDraftCalls)) {throw new Error('Missing draft log');}
    const calls: Array<unknown> = host.paperDraftCalls;
    return calls;
  });
}

test('Enter keeps the highlight and Ctrl+Enter saves its comment for an offline draft linked to the source', async ({page, app}) => {
  const title = 'Observations by the river';
  const quote = 'First kingfisher sighting.';
  const comment = 'Check the date in the diary.';
  const id = await page.evaluate(async body => {
    const saved = await window.skaz.request<KbMaterialAdded>({method:'POST', path:'/kb/materials/text',
      body:{...body, folder_id:'fld-inbox', to_wiki:false}});
    if (!saved.ok) {throw new Error(saved.detail);}
    return saved.data.material.id;
  }, {title, text:quote + '\n\nSecond observation.'});
  await page.locator('[data-rail=materials]').click();
  await page.locator('.mt-row').filter({hasText:title}).press('Control+Enter');
  const first = page.locator('[data-fragment]').first();
  await expect(first).toHaveText(quote);
  await first.click();
  await selectText(first);
  await expect(page.locator('.r51-draft')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(first.locator('mark[data-annotation]')).toHaveText(quote);
  const card = page.locator('.r50p__ann');
  await expect(card.locator('blockquote')).toHaveText(quote);
  await card.getByText('Add a comment…').click();
  const field = card.getByLabel('Comment');
  await field.fill(comment);
  await field.press('Control+Enter');
  await expect(field).toBeHidden();
  await expect(card.getByText(comment)).toBeVisible();

  const marks = await page.evaluate(async mid => {
    const result = await window.skaz.request<KbAnnotations>({method:'GET', path:'/kb/materials/' + mid + '/annotations'});
    if (!result.ok) {throw new Error(result.detail);}
    return result.data.annotations;
  }, id);
  expect(marks).toMatchObject([{anchor:{quote}, comment}]);
  const draft = {title:'Riverside diary', body:marks.map(a => a.anchor.quote + ' ' + a.comment).join('\n')};
  const calls = await offlineDraft(app, id, draft);
  await page.getByRole('button', {name:'Create note'}).click();
  const dialog = page.getByRole('dialog', {name:'New note from this material'});
  const save = dialog.getByRole('button', {name:'Save note'});
  const note = dialog.getByRole('textbox', {name:'Note', exact:true});
  // Nothing is generated until it is asked for.
  await expect(note).toHaveValue('');
  expect(await calls()).toEqual([]);
  await dialog.getByRole('button', {name:'Generate draft'}).click();
  await expect(note).toHaveAttribute('aria-busy','true');
  await expect(save).toBeDisabled();
  await app.evaluate(() => {
    if (!globalThis.paperDraftFinish) {throw new Error('Missing draft job');}
    globalThis.paperDraftFinish();
  });
  await expect(dialog).toContainText('Draft ready');
  await expect(dialog.getByLabel('Title')).toHaveValue(draft.title);
  await expect(note).toHaveValue(quote + ' ' + comment);
  const edited = draft.body + ' Seen in May.';
  await note.fill(edited);
  await save.click();
  await page.locator('.toast').getByRole('button', {name:'Open'}).click();
  const view = page.locator('.wk-page');
  await expect(view.locator('.pg-title')).toHaveText(draft.title);
  await expect(view).toContainText(edited);
  await expect(view.locator('tbody')).toContainText(title);
  await expect.poll(calls).toEqual(['POST','GET','DELETE']);
});

readerTest('Wiki filters all five kinds and routes F2, Escape, Enter and Ctrl+Enter to the focused page', async ({page}) => {
  const title = 'High water mark';
  await page.evaluate(async title => {
    const result = await window.skaz.request({method:'POST', path:'/kb/wiki/paper/note', body:{title, body:'Early spring level.'}});
    if (!result.ok) {throw new Error(result.detail);}
  }, title);
  await page.locator('[data-rail=wiki]').click();
  const tabs = page.getByRole('tablist', {name:'Kinds'});
  const rows = page.locator('.wk-index tr.row');
  const concepts = ['Frequency', 'Periodic motion'];
  const filters = [
    {name:/^Analyses/, titles:[]},
    {name:/^Folder overviews/, titles:[]},
    {name:/^Concepts/, titles:concepts},
    {name:/^All/, titles:[...concepts,title]},
    {name:/^Notes/, titles:[title]},
  ];
  for (const {name, titles} of filters) {
    const tab = tabs.getByRole('tab', {name});
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected','true');
    await expect(tab.locator('.n')).toHaveText(String(titles.length));
    await expect(rows).toHaveCount(titles.length);
    for (const text of titles) {await expect(rows.filter({hasText:text})).toHaveCount(1);}
  }
  const input = page.getByRole('textbox', {name:'Rename page'});
  await rows.press('F2');
  await expect(input).toHaveValue(title);
  await input.fill('Discard these changes');
  await input.press('Escape');
  await expect(input).toBeHidden();
  await expect(rows).toContainText(title);
  await rows.press('Enter');
  const next = 'Low water mark';
  await input.fill(next);
  await input.press('Enter');
  await expect(input).toBeHidden();
  await expect(rows).toContainText(next);
  await expect(page.locator('#wk-list [data-row]').filter({hasText:next})).toBeVisible();
  await rows.press('Control+Enter');
  await expect(page.locator('.wk-page .pg-title')).toHaveText(next);
  await expect(page.locator('.wk-page')).toContainText('Early spring level.');
});

// The quote opens with its exact address, so the parts are separate lines.
async function expectDraft(page: Page, title: string, ...parts: Array<string | RegExp>) {
  await expect(page.locator('[data-rail=chats]')).toHaveAttribute('aria-current','page');
  const field = page.locator('textarea.cmp__field');
  await expect.poll(() => field.inputValue()).toContain(title);
  const value = await field.inputValue();
  expect(value).toMatch(/«[^]+»/u);
  for (const part of parts) {
    if (typeof part === 'string') {expect(value).toContain(part);}
    else {expect(value).toMatch(part);}
  }
}

readerTest('a moved video keeps its transcript, relocates, seeks by transcript and quotes a timestamp in Ask', async ({page, app, dir}) => {
  // Both paths belong to this reader fixture. The native picker and Finder
  // never open. IPC, file validation, playback and transcript navigation stay real.
  const docs = join(dir,'Documents');
  const inputs = (await readdir(docs, {withFileTypes:true})).find(f => f.isDirectory() && f.name.startsWith('reader-inputs-'));
  if (!inputs) {throw new Error('Missing local reader fixtures');}
  const moved = join(docs,inputs.name,'relocated.webm');
  await rename(join(docs,inputs.name,'two-hours.webm'), moved);
  await app.evaluate(({dialog, shell}, moved) => {
    dialog.showOpenDialog = async () => ({canceled:false, filePaths:[moved]});
    shell.showItemInFolder = file => {Object.assign(globalThis, {paperRevealed:file});};
  }, moved);
  const title = 'Offline two hour video';
  await showInput(page, title);
  const player = page.locator('.m52[data-kind=video]');
  const gone = player.locator('.m52v__gone');
  await expect(gone).toContainText('two-hours.webm isn’t where it was');
  await player.getByRole('tab', {name:/Moments/}).click();
  await gone.getByText('Read the transcript').click();
  const line = player.locator('.m52t li').first();
  await expect(line.locator('.m52t__x')).toContainText('Sample passage number 1.');
  await gone.getByText('Find the file…').click();
  const media = player.locator('video');
  await expect.poll(() => media.evaluate(el => el.closest('video')?.duration)).toBe(7200);
  await expect(gone).toBeHidden();
  await player.getByText('Show in folder').click();
  await expect.poll(() => app.evaluate(() => {
    const host:object = globalThis;
    return 'paperRevealed' in host && typeof host.paperRevealed === 'string' ? host.paperRevealed : '';
  })).toBe(moved);

  await expect(media).toHaveJSProperty('controls',true);
  await line.locator('.m52t__t').click();
  await expect(player).toHaveAttribute('data-playing','true');
  await media.evaluate(el => el.closest('video')?.pause());
  await expect(player).not.toHaveAttribute('data-playing','true');
  await page.keyboard.press('m');
  const still = page.locator('.m52-mo').getByRole('checkbox', {name:/No still/});
  await expect(still).toBeDisabled();
  await expect(still).not.toBeChecked();
  await page.locator('.m52-mo').getByText('Cancel').click();
  const text = line.locator('.m52t__x');
  const quote = await text.innerText();
  const time = await line.locator('.m52t__t').innerText();
  await selectText(text);
  await page.locator('.m52-am').getByRole('button', {name:'Ask', exact:true}).click();
  await expectDraft(page, title, '«' + quote + ' (' + time + '–');
});

readerTest('pan a picture, return to its Text pane and drag the chart comparison before asking about that figure', async ({page}) => {
  await showInput(page, 'Offline chart image');
  const picture = page.locator('.m52i__img img');
  await expect.poll(() => picture.evaluate(el => el.closest('img')?.naturalWidth ?? 0)).toBeGreaterThan(0);
  await picture.hover();
  const box = await picture.boundingBox();
  if (!box) {throw new Error('Missing photo');}
  await page.mouse.down();
  await page.mouse.move(box.x + box.width/2 + 25, box.y + box.height/2 + 18, {steps:6});
  await page.mouse.up();
  await expect.poll(async () => (await picture.boundingBox())?.x ?? 0).toBeGreaterThan(box.x + 20);
  await expect.poll(async () => (await picture.boundingBox())?.y ?? 0).toBeGreaterThan(box.y + 13);
  await page.getByRole('tab', {name:/Fragments/}).click();
  await expect(page.locator('.m52i__found')).toBeHidden();
  await page.getByRole('tab', {name:'Text', exact:true}).click();
  await expect(page.getByRole('tabpanel')).toContainText('Found in the picture');
  await expect(page.locator('.m52i__found')).toBeAttached();
  await page.getByLabel('All materials', {exact:true}).click();

  const title = 'Offline chart document';
  await showInput(page, title);
  await page.locator('.f52[data-source=vector]').getByLabel('The numbers').click();
  const detail = page.locator('.f52d');
  const figure = detail.locator('.f52');
  const caption = await detail.locator('.f52d__h b').innerText();
  await figure.getByLabel('Drag to compare').hover();
  const chart = await figure.locator('.f52__pic').boundingBox();
  if (!chart) {throw new Error('Missing figure comparison');}
  await page.mouse.down();
  await page.mouse.move(chart.x + chart.width*.72, chart.y + chart.height/2, {steps:6});
  await page.mouse.up();
  const cut = () => figure.evaluate(el => Number.parseFloat(getComputedStyle(el).getPropertyValue('--cut')));
  await expect.poll(cut).toBeGreaterThan(70);
  expect(await cut()).toBeLessThan(74);
  await detail.getByRole('button', {name:'Ask about it'}).click();
  await expectDraft(page, title, /«p\. 1 · fig-1-1 · Area \(x, y, w, h\) /u, '\n' + caption + '\n"Series","X","Y"',
    /\n"Series 1","[\d.]+","[\d.]+","drawing",""\n… \d+ more rows»/u);
});

// This fixture starts at the output of Office conversion. It exercises the
// stored document, slide thumbnails, notes and clips without launching Office.
const slides = String.raw`
import asyncio, sys, tempfile
from dataclasses import replace
from io import BytesIO
from pathlib import Path
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import Origin
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.intake import Original, prepare_pdf
from skaz.knowledge.sources.service import SourceService
sys.path.insert(0, "backend/tests/knowledge")
from pdf_fixtures import line

def slides_pdf():
    # Use the same Helvetica fixture as pdf_fixtures.make_pdf on 16:9 slides.
    writer = PdfWriter()
    font = writer._add_object(DictionaryObject({
        NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
        NameObject("/BaseFont"): NameObject("/Helvetica"), NameObject("/Encoding"): NameObject("/WinAnsiEncoding"),
    }))
    for heading in ("The river in May", "The river in June"):
        page = writer.add_blank_page(640, 360)
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font}),
        })
        stream = DecodedStreamObject()
        stream.set_data(line(heading, 220, size=20))
        page[NameObject("/Contents")] = writer._add_object(stream)
    buffer = BytesIO()
    writer.write(buffer)
    return buffer.getvalue()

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
    title = "Offline stored slides"
    data = slides_pdf()
    deck = prepare_pdf(data, origin=Origin(type="file", file_name="River.pptx"),
                       fallback=title, original=Original("original.pdf", data=data))
    notes = ["Show the tall reeds.", "Compare both banks."]
    deck = replace(deck, title=title, extra={**deck.extra, "speaker_notes": notes})
    asyncio.run(SourceService(kb).add_prepared(deck, INBOX_ID, to_wiki=False))
finally:
    kb.close()
`;

const slideTest = test.extend({
  dir: async ({dir}, provide) => {
    await promisify(execFile)(python, ['-c', slides, dir], {cwd:root, env:environment(dir)});
    await provide(dir);
  },
});

slideTest('stored slides support thumbnails, speaker notes, keyboard paging, the text outline and saving a slide', async ({page}) => {
  await page.locator('[data-rail=materials]').click();
  await page.locator('.mt-row').filter({hasText:'Offline stored slides'}).press('Control+Enter');
  const deck = page.locator('.m52[data-kind=slides]');
  const thumbs = deck.getByRole('navigation', {name:'Slides'}).getByRole('button');
  const notes = deck.locator('.m52s__notes');
  await expect(thumbs).toHaveCount(2);
  await expect(thumbs.first()).toHaveAttribute('aria-current','true');
  await expect(notes.locator('p')).toHaveText('Show the tall reeds.');
  await notes.getByText('Speaker notes').click();
  await expect(notes.locator('p')).toBeHidden();
  await notes.getByText('Speaker notes').click();
  await thumbs.last().click();
  await expect(notes.locator('p')).toHaveText('Compare both banks.');
  await expect(deck.locator('.m52s__stage img')).toBeVisible();
  for (const [key,index] of [['ArrowLeft',0], ['ArrowRight',1], ['PageUp',0], ['PageDown',1]] as const) {
    await page.keyboard.press(key);
    await expect(thumbs.nth(index)).toHaveAttribute('aria-current','true');
    await expect(deck.locator('.m52s__pg b')).toHaveText(String(index + 1));
  }
  await deck.getByLabel('Save this slide').click();
  const card = deck.locator('.m52-fr[data-k=slide]');
  await expect(card.locator('header')).toContainText('Slide 2');
  await deck.getByRole('tab', {name:'Text', exact:true}).click();
  await deck.locator('.m52s__outline button').filter({hasText:'The river in May'}).click();
  await expect(thumbs.first()).toHaveAttribute('aria-current','true');
  await deck.getByRole('tab', {name:/Fragments/}).click();
  await card.getByLabel('Show it').click();
  await expect(thumbs.last()).toHaveAttribute('aria-current','true');
  await expect(notes.locator('p')).toHaveText('Compare both banks.');
  await card.getByLabel('Delete').click();
  await expect(card).toHaveCount(0);

  const stage = deck.locator('.m52s__stage');
  await expect(stage).toContainText('June');
  await deck.getByLabel('Select an area').click();
  const bounds = await stage.boundingBox();
  if (!bounds) {throw new Error('Missing slide');}
  await page.mouse.move(bounds.x + bounds.width*.05, bounds.y + bounds.height*.2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width*.7, bounds.y + bounds.height*.6, {steps:8});
  await page.mouse.up();
  await page.locator('.m52-am').getByRole('button', {name:'Ask', exact:true}).click();
  await expectDraft(page, 'Offline stored slides', /«Slide 2 · Area \(x, y, w, h\) 5%, 20%, 65%, 40%\nThe river in June»/u);
});

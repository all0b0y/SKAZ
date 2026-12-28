import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Page } from 'playwright';
import { environment, python, root } from './desktop';
import { test, expect } from './fixture';

async function seed(page: Page, titles: Array<string>, folders: Array<string> = []) {
  await page.evaluate(async ({titles, folders}) => {
    for (const name of folders) {
      const result = await window.skaz.request({method:'POST', path:'/kb/folders', body:{name}});
      if (!result.ok) {throw new Error(result.detail);}
    }
    for (const title of titles) {
      const result = await window.skaz.request({method:'POST', path:'/kb/materials/text',
        body:{title, text:title + ' local field report.', folder_id:'fld-inbox', to_wiki:false}});
      if (!result.ok) {throw new Error(result.detail);}
    }
  }, {titles, folders});
}

test('Finder keyboard navigation, nonadjacent selection, both Copy buttons and filtered Move', async ({page, app}) => {
  await app.evaluate(({clipboard}) => {
    const copies: Array<string> = [];
    Object.assign(globalThis, {paperMaterialCopies:copies});
    clipboard.writeText = async text => {copies.push(text);};
  });
  const copied = () => app.evaluate(() => {
    const host: object = globalThis;
    return 'paperMaterialCopies' in host ? host.paperMaterialCopies : [];
  });
  await seed(page, ['Wetlands', 'Birches', 'Fens'], Array.from({length:9}, (_, i) => 'Sector ' + i));
  await page.locator('[data-rail=materials]').click();
  const sort = page.getByRole('button', {name:'Sort', exact:true});
  await sort.click();
  const options = page.getByRole('listbox', {name:'Sort'});
  await expect(options.getByRole('option', {name:'Recently added'})).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(options.getByRole('option', {name:'Most cited in the wiki'})).toBeFocused();
  for (const key of ['Home', 'End', 'Home', 'ArrowDown', 'Enter']) {await page.keyboard.press(key);}
  await expect(sort).toHaveText('Title');

  const rows = page.locator('.mt-row');
  const pane = page.locator('.m50p__t');
  const bar = page.getByRole('toolbar', {name:'Selection actions'});
  await expect(rows.locator('.mt-name')).toHaveText(['Birches', 'Fens', 'Wetlands']);
  await rows.first().press('End');
  await expect(pane).toHaveText('Wetlands');
  await rows.last().press('ArrowUp');
  await expect(pane).toHaveText('Fens');
  await rows.nth(1).press('Home');
  await expect(pane).toHaveText('Birches');
  await rows.first().press('Escape');
  await expect(pane).toHaveCount(0);
  await rows.last().press('ControlOrMeta+ArrowDown');
  await expect(page.locator('.rdr-title')).toHaveText('Wetlands');
  await page.getByRole('button', {name:'All materials', exact:true}).click();

  await rows.first().click({modifiers:['ControlOrMeta']});
  await bar.getByRole('button', {name:'Rename'}).click();
  const rename = page.getByRole('textbox', {name:'Rename material'});
  await rename.fill('Discarded title');
  await rename.press('Escape');
  await expect(rows.first()).toContainText('Birches');
  await rows.last().click({modifiers:['ControlOrMeta']});
  await expect(bar).toContainText('2 selected');
  await expect(bar.getByRole('button', {name:'Rename'})).toHaveCount(0);
  await bar.getByRole('button', {name:'Copy'}).click();
  await expect.poll(copied).toEqual(['Birches\nWetlands']);
  await rows.first().click({button:'right'});
  await page.getByRole('menu').getByText('Copy', {exact:true}).click();
  await expect.poll(copied).toEqual(['Birches\nWetlands','Birches\nWetlands']);
  await rows.first().press('Delete');
  const removal = page.getByRole('dialog', {name:'Remove materials'});
  await expect(removal).toContainText('Remove 2 materials');
  await page.keyboard.press('Escape');
  await expect(removal).toHaveCount(0);
  await expect(rows).toHaveCount(3);

  await rows.first().press('ControlOrMeta+m');
  const move = page.getByRole('dialog', {name:'Move to folder'});
  await move.getByRole('button', {name:'Folder'}).click();
  const search = page.getByRole('textbox', {name:'Search Folder'});
  await search.fill('Absent sector');
  await expect(page.locator('.dd50__none')).toHaveText('Nothing matches «Absent sector»');
  await search.fill('Sector 8');
  await expect(page.getByRole('option')).toHaveCount(1);
  await expect(page.getByRole('option')).toContainText('Sector 8');
  await search.press('Enter');
  await expect(move.getByRole('button', {name:'Folder'})).toHaveText('Sector 8');
  await move.getByRole('button', {name:'Move', exact:true}).click();
  const folder = page.locator('[data-act=mt-folder]').filter({hasText:'Sector 8'});
  await expect(folder.locator('.n')).toHaveText('2');
  await expect(move.locator('.mt-outcomes li')).toHaveCount(2);
  await move.getByRole('button',{name:'Done'}).click();
  await folder.click();
  await expect(rows.locator('.mt-name')).toHaveText(['Birches', 'Wetlands']);
  await folder.press('F2');
  await page.getByRole('textbox', {name:'Rename folder'}).fill('North bank');
  await page.keyboard.press('Enter');
  await expect(page.locator('.tb-crumb h1')).toContainText('North bank');

  await page.getByRole('button', {name:'Shelf', exact:true}).click();
  const covers = page.locator('[data-act=m50-pick]');
  await covers.last().press('F2');
  await rename.fill('Water meadows');
  await rename.press('Enter');
  await expect(page.getByRole('button', {name:'Water meadows', exact:true})).toBeVisible();
  await covers.last().click();
  await covers.last().press('Shift+ArrowUp');
  await expect(bar).toContainText('2 selected');
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await page.locator('.m50s__t').filter({hasText:'Water meadows'}).dblclick();
  await expect(page.locator('.rdr-title')).toHaveText('Water meadows');
});

// Persist example statuses in an isolated library, without starting an import,
// a recognition process or a background agent. The catalogue itself is real.
const catalogSeed = String.raw`
import sys, tempfile
from pathlib import Path
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.service import KnowledgeService

base = Path(sys.argv[1]).resolve(strict=True)
if not base.is_relative_to(Path(tempfile.gettempdir()).resolve()) or not base.name.startswith("skaz-paper-"):
    raise ValueError("Expected a disposable profile.")
docs = base / "Documents"
kb = KnowledgeService(base / "data", documents_dir=docs, documents_sandbox=docs)
try:
    kb.start()
    if kb.require().root.resolve() != docs / "SKAZ":
        raise ValueError("Unexpected library directory.")
    for i in range(13):
        kb.create_material(INBOX_ID, f"Survey {i}", "text", [], status="processing")
    kb.create_material(INBOX_ID, "Damaged report", "pdf", [], status="failed")
    kb.create_material(INBOX_ID, "Field handbook", "book", [FragmentInput("Chapter one.")])
    kb.create_material(INBOX_ID, "Field presentation", "pdf", [FragmentInput("First slide.", page=1)],
                       origin=Origin(type="file", file_name="field.pptx"))
    web = kb.create_material(INBOX_ID, "Tide tables", "web", [FragmentInput("Local tide table.")],
                             origin=Origin(type="url", url="https://example.invalid/tides"))
    with kb.db.write() as conn:
        conn.execute("""INSERT INTO jobs(id,kind,target_id,state,created_at,updated_at)
                        VALUES('job-offline','ingest',?,'failed',?,?)""",
                     (web.manifest.id, web.manifest.created_at, web.manifest.created_at))
finally:
    kb.close()
`;

const catalogTest = test.extend({
  dir: async ({dir}, provide) => {
    await promisify(execFile)(python, ['-c', catalogSeed, dir], {cwd:root, env:environment(dir)});
    await provide(dir);
  },
});

catalogTest('processing overflow, populated status and kind filters and duplicate open before import', async ({page}) => {
  await page.locator('[data-rail=materials]').click();
  const rows = page.locator('.mt-row');
  const names = rows.locator('.mt-name');
  const reading = page.getByRole('region', {name:'SKAZ is reading'});
  await expect(reading.getByRole('listitem')).toHaveCount(12);
  await reading.getByRole('button', {name:'Processing · 13'}).click();
  await expect(rows).toHaveCount(13);
  await expect(rows.locator('.mst')).toHaveText(Array.from({length:13}, () => 'Reading'));
  const status = page.locator('[data-act=mt-status]');
  await status.filter({hasText:'Wiki failed'}).click();
  await expect(names).toHaveText(['Tide tables']);
  await expect(rows.locator('.mst')).toHaveText('Wiki failed');
  await status.filter({hasText:'Import failed'}).click();
  await expect(names).toHaveText(['Damaged report']);
  await expect(rows.locator('.mst')).toHaveText('Import failed');
  await page.locator('[data-act=mt-folder][data-id=all]').click();
  await expect(rows).toHaveCount(17);
  for (const [kind, title] of [['PDF','Damaged report'], ['Books','Field handbook'],
    ['Presentations','Field presentation'], ['Web','Tide tables']] as const) {
    await page.getByRole('button', {name:'Kind', exact:true}).click();
    await page.getByRole('option', {name:kind, exact:true}).click();
    await expect(names).toHaveText([title]);
  }

  // The fragment differs, but the local URL key is identical. Never press Add.
  await page.getByRole('button',{name:'Add material',exact:true}).click();
  const dialog = page.getByRole('dialog', {name:'Add material'});
  const field = dialog.getByLabel('Link or any text');
  await field.fill('https://example.invalid/tides#hours');
  await field.press('Enter');
  await expect(dialog.locator('.ai-dup')).toContainText('Already in your library');
  await expect(dialog.getByRole('button', {name:'Add', exact:true})).toBeDisabled();
  await dialog.getByRole('button', {name:'open it'}).click();
  await expect(page.locator('.rdr-title')).toHaveText('Tide tables');
  await page.getByRole('button', {name:'All materials', exact:true}).click();
  await expect(rows).toHaveCount(17);
});

test('retry a failed list and recover in the same palette with wrapping arrows', async ({page, app}) => {
  await seed(page, ['Driftwood']);
  await app.evaluate(() => {
    const original = globalThis.fetch;
    const pending = new Set(['/kb/paper/materials', '/kb/paper/search']);
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href);
      if (init?.method === 'GET' && url.hostname === '127.0.0.1' && pending.delete(url.pathname)) {
        throw new Error('Temporary local read failure');
      }
      return original(input, init);
    };
  });
  await page.locator('[data-rail=materials]').click();
  const failure = page.locator('.m50pg').getByRole('alert');
  await expect(failure).toContainText('Temporary local read failure');
  await failure.getByRole('button', {name:'Try again'}).click();
  await expect(page.locator('.mt-name')).toHaveText('Driftwood');

  await page.locator('.kb-find').click();
  const input = page.locator('.ps input');
  const preview = page.locator('.ps-pv h3');
  await input.press('ArrowUp');
  await expect(preview).toHaveText('Record a lecture');
  await input.press('ArrowDown');
  await expect(preview).toHaveText('New chat');
  await input.fill('Unavailable');
  await expect(page.locator('.toast')).toContainText('Temporary local read failure');
  await expect(input).toBeFocused();
  await input.fill('Driftwood');
  await page.locator('.ps-scopes [data-s=materials]').click();
  await expect(page.locator('.ps-row[data-group=materials] mark')).toHaveText('Driftwood');
  await input.press('ArrowUp');
  await expect(page.locator('.ps-row[aria-selected=true]')).toHaveAttribute('data-group', 'materials');
  await expect(preview).toHaveText('Driftwood');
  await input.press('Enter');
  await expect(page.locator('.rdr-title')).toHaveText('Driftwood');
  await page.locator('.kb-find').click();
  await expect(preview).toHaveText('Driftwood');
  await input.press('Enter');
  await expect(input).toHaveValue('Driftwood');
  await expect(page.locator('.ps-row[data-group=materials]')).toHaveCount(1);
  await input.fill('qzxnonexistent');
  await expect(page.locator('.ps-none')).toContainText('Nothing in the library matches');
  await expect(page.locator('.ps-row')).toHaveCount(1);
  await expect(page.locator('.ps-row--ask')).toHaveAttribute('aria-selected', 'true');
  await input.press('Escape');
  await expect(page.locator('.rdr-title')).toHaveText('Driftwood');
});

test('idle recording folder and keyboard microphone choice reach Record instead without hardware', async ({page}) => {
  await seed(page, [], ['Survey recordings']);
  await page.evaluate(async () => {
    const reply = await window.skaz.request({method:'PUT', path:'/kb/settings/speech',
      body:{provider:'local_whisper', cloud_consent:false}});
    if (!reply.ok) {throw new Error(reply.detail);}
    const devices = navigator.mediaDevices;
    devices.enumerateDevices = async (): Promise<Array<MediaDeviceInfo>> => [{
      kind:'audioinput', deviceId:'test-mic', groupId:'offline', label:'Survey microphone', toJSON:() => ({}),
    }];
    devices.getDisplayMedia = async () => {throw new Error('No computer sound in this test');};
    devices.getUserMedia = async constraints => {
      const audio = constraints?.audio;
      const id = typeof audio === 'object' && audio.deviceId;
      if (id && typeof id === 'object' && 'exact' in id && id.exact === 'test-mic') {
        throw new Error('Survey microphone is offline');
      }
      throw new Error('Unexpected microphone selection');
    };
  });
  const button = page.locator('.kb-rec').getByRole('button', {name:'Record',exact:true});
  const options = page.getByRole('dialog', {name:'Recording options'});
  await button.click();
  await options.getByRole('radio', {name:/Survey recordings/}).click();
  await expect(button).toHaveText('');
  await expect(options.locator('.recp__into')).toHaveText('Survey recordings');
  const mic = options.locator('[data-act=rec-mic]');
  await mic.press('Space');
  const device = page.getByRole('menuitemradio', {name:'Survey microphone'});
  await device.click();
  await expect(mic).toContainText('Survey microphone');
  await mic.press('Enter');
  await expect(device).toHaveAttribute('aria-checked','true');
  await page.keyboard.press('Escape');
  await expect(device).toHaveCount(0);
  await expect(options).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(options).toHaveCount(0);
  await button.click();
  await expect(mic).toContainText('Survey microphone');
  await expect(options.getByRole('radio', {name:/Survey recordings/})).toHaveAttribute('aria-checked','true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+i');
  await page.getByRole('button', {name:'Record instead'}).click();
  await expect(page.locator('.toast')).toContainText('Survey microphone is offline');
  await expect(page.locator('.kb-rec')).toHaveAttribute('data-state', 'idle');
  await expect(button).toBeEnabled();
});

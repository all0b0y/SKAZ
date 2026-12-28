import type { Page } from 'playwright';
import type { KbFreshnessMark, KbFreshnessMarks, KbMaterialAdded, KbMaterialRepeats } from '../src/types';
import { expect, test } from './fixture';

const title = 'Spacing in the classroom';
const passages = ['The early decline is steep.', 'Several shorter sessions help.', 'The timetable matters.'];

async function addSource(page: Page) {
  return page.evaluate(async body => {
    const added = await window.skaz.request<KbMaterialAdded>({method:'POST', path:'/kb/materials/text',
      body:{...body, folder_id:'fld-inbox', to_wiki:false}});
    if (!added.ok) {throw new Error(added.detail);}
    return added.data.material.id;
  }, {title, text: passages.join('\n\n')});
}

async function openSource(page: Page) {
  await page.locator('[data-rail=materials]').click();
  await page.locator('.mt-row').filter({hasText:title}).press('Control+Enter');
  await expect(page.locator('.rdr-title')).toHaveText(title);
}

test('J2 · opening a material only reads marks, version and dismissal actions require a click', async ({app, page}) => {
  const material = await addSource(page);
  const source = 'https://example.org/study';
  const base: KbFreshnessMark = {
    id:'version', material_id:material, kind:'new_version', reason:'Newer version',
    evidence_label:'arXiv', evidence_url:null, checked_at:'2025-12-10T18:00:00Z',
    replacement_work_id:null, version:'v3', current_version:'v1', created_at:'2025-12-10T18:00:00Z',
    publication:{date:'2025-12-02', year:2025, month:12, precision:'day', origin:'arxiv', evidence_url:null},
    affected_statements:[], actions:['replace_version','keep_marked'], kept_marked:false,
  };
  const data: KbFreshnessMarks = {
    marks:[base, {...base, id:'retracted', kind:'retracted', evidence_label:'Crossref',
      checked_at:'2025-11-14T12:00:00Z', actions:['keep_marked'],
      affected_statements:[1,2,3,3].map(n => ({page_id:'p'+n, title:'Citing page '+n, sole_source:true, also_supported_by:[]}))},
    {...base, id:'gone', kind:'link_gone', actions:['keep_marked'], evidence_url:source}],
    last_link_check:{material_id:material,url:source,outcome:'confirmed_gone',reason:'http_404',status_code:404,
      checked_at:base.checked_at,first_gone_at:'2025-12-07T18:00:00Z',confirm_after:null},
  };
  await app.evaluate((_electron,{material,data}) => {
    const local = globalThis.fetch;
    const actions: Array<string> = [];
    Object.assign(globalThis, {readerActions:actions});
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href);
      if (url.hostname !== '127.0.0.1') {throw new Error('Offline library only');}
      if (url.pathname === '/kb/materials/'+material+'/freshness') {return Response.json(data);}
      if (!url.pathname.startsWith('/kb/freshness/')) {return local(input,init);}
      const mark = data.marks.find(m => '/kb/freshness/marks/'+m.id+'/act' === url.pathname);
      if (!mark || init?.method !== 'POST') {throw new Error('Unexpected freshness request');}
      const body: {action:string} = JSON.parse(String(init.body));
      actions.push(mark.id+'/'+body.action);
      if (body.action === 'keep_marked') {mark.kept_marked = true;}
      if (body.action === 'replace_version') {mark.actions = ['keep_marked'];}
      return Response.json({mark, ingest_job_id:null});
    };
  }, {material, data});
  const calls = () => app.evaluate(() => {
    const host: object = globalThis;
    if (!('readerActions' in host) || !Array.isArray(host.readerActions)) {throw new Error('Missing action log');}
    const actions: Array<unknown> = host.readerActions;
    return actions;
  });
  await openSource(page);
  const rows = page.locator('.m54-fresh .m54-note');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('Version 3 came out on 2 Dec. Yours is version 1.');
  await expect(rows.nth(1)).toContainText('Crossref, 14 Nov. Three wiki pages cite it.');
  await expect(rows.last()).toContainText('Checked twice, last on 10 Dec. Your copy is safe.');
  await expect(page.getByRole('link',{name:'Search the archive'})).toHaveAttribute('href','https://web.archive.org/web/*/'+source);
  await page.getByRole('button',{name:'Show the pages'}).click();
  await expect(page.getByRole('button',{name:/Citing page/})).toHaveCount(3);
  await page.keyboard.press('Escape');
  expect(await calls()).toEqual([]);
  await rows.last().getByRole('button',{name:'Dismiss'}).click();
  await expect(rows).toHaveCount(2);
  await page.getByRole('button',{name:'Get version 3'}).click();
  await expect(page.getByRole('button',{name:'Get version 3'})).toHaveCount(0);
  expect(await calls()).toEqual(['gone/keep_marked','version/replace_version']);
});

test('J3 · fold only fully repeated paragraphs, preserve mixed text and original annotation offsets', async ({app, page}) => {
  const material = await addSource(page);
  const repeats: KbMaterialRepeats = {
    material_id:material, status:'checked', percent:70, total:10, repeated:7, checked_at:'2025-12-12T10:00:00Z', from_materials:[],
    paragraphs:[1,2,3].map(seg => ({paragraph_id:'n'+seg, fragment_ids:[seg], wiki_refs:[{page_id:'p'+seg,title:'Observation '+seg}],
      from_materials:[], repeated_statements:seg===3?1:3, total_statements:seg===3?4:3, fully_repeated:seg!==3})),
  };
  await app.evaluate((_electron,repeats) => {
    const local = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href);
      if (url.hostname !== '127.0.0.1') {throw new Error('Offline library only');}
      return url.pathname === '/kb/materials/'+repeats.material_id+'/repeats' ? Response.json(repeats) : local(input, init);
    };
  }, repeats);
  await openSource(page);
  const read = page.locator('.m54-read');
  await expect(read).toContainText('About 70% of this is already in your wiki');
  await expect(read.locator('.rep')).toHaveCount(2);
  await expect(read.locator('.rep small').first()).toHaveText('Already in «Observation 1»');
  const text = read.locator('[data-fragment]');
  await expect(text).toHaveText(passages);
  await read.getByRole('button',{name:'Hide what’s known'}).click();
  await expect(read.locator('[data-fragment]:visible')).toHaveText([passages[2]!]);
  await read.getByRole('button',{name:'2 paragraphs you already have'}).click();
  await expect(read.locator('[data-fragment]:visible')).toHaveText(passages);
  await read.getByRole('button',{name:'Hide what’s known'}).click();
  await read.getByRole('button',{name:'Show everything'}).click();
  await expect(read.locator('[data-fragment]:visible')).toHaveText(passages);
});

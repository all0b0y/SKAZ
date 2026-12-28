import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { go, invalidate, report, toast } from '../core';
import type { BridgeRequest } from '../types';
import Wiki from './index';
import { DeletePages } from './PageActions';

const request = vi.hoisted(() => {
  const mock = vi.fn<(input:BridgeRequest)=>ReturnType<typeof success>>();
  vi.stubGlobal('ResizeObserver', class {observe() {} disconnect() {}});
  vi.stubGlobal('skaz', { request:mock });
  vi.stubGlobal('matchMedia', () => ({matches:false, addEventListener() {}, removeEventListener() {}}));
  return mock;
});
vi.mock('../core', async () => ({
  ...await import('../shared/network'), ...await import('../shared/layers'), ...await import('../shared/finder'),
  useRoute:()=>({p:{}}), go:vi.fn(), toast:vi.fn(), report:vi.fn(), Icon:()=>null,
}));

const success = (data:unknown) => Promise.resolve({ok:true,status:200,data});
const recent = '/kb/wiki/recently-deleted';
const click = (name:string) => fireEvent.click(screen.getByRole('button',{name}));
const page = {id:'pg-1', kind:'concept', title:'Entropy'};
const shown = {page, linking_pages:[], sources:[], user_notes:0};
function shell(children:React.ReactNode) {
  render(<div className="kb-app"><div className="kb-aside__sheet"/></div>);
  render(children);
}
const undo = async () => {
  await waitFor(()=>expect(toast).toHaveBeenCalledWith(expect.any(String), 'ok', expect.objectContaining({label:'Undo'})));
  await vi.mocked(toast).mock.calls.at(-1)?.[2]?.onClick();
};

afterEach(() => {
  cleanup();
  invalidate('wiki');
  vi.clearAllMocks();
});
afterAll(()=>vi.unstubAllGlobals());

it('explains recovery and lets one Undo restore the deletion', async () => {
  request.mockImplementation(({method})=>success(method==='POST' ? {warnings:[]} : {...shown,undo_id:'one'}));
  shell(<DeletePages ids={[page.id]} close={vi.fn()} onDeleted={vi.fn()}/>);
  await screen.findByRole('dialog',{name:'Delete «Entropy»?'});
  expect(screen.getByText(/30 days/).textContent).toMatch(/materials.*again/);
  click('Delete page');
  await undo();
  expect(toast).toHaveBeenCalledWith('«Entropy» deleted','ok',expect.anything());
  expect(request).toHaveBeenCalledWith(expect.objectContaining({method:'POST',path:recent + '/one/restore'}));
});

it('undoes a selection in reverse order and reports a changed page', async () => {
  request.mockImplementation(({method,path})=>success(method==='DELETE'
    ? {...shown,undo_id:path.split('/').at(-1)} : {warnings:path.includes('pg-2') ? ['Newer links kept.'] : []}));
  shell(<DeletePages ids={['pg-1','pg-2']} close={vi.fn()} onDeleted={vi.fn()}/>);
  click('Delete pages');
  await undo();
  expect(request.mock.calls.filter(([r])=>r.method==='POST').map(([r])=>r.path)).toEqual([
    recent+'/pg-2/restore',recent+'/pg-1/restore',
  ]);
  expect(report).toHaveBeenCalledWith(expect.stringContaining('Newer links kept.'));
});

it('puts collapsed recoveries below All pages and removes the empty section', async () => {
  let deleted = true;
  request.mockImplementation(({method,path})=>{
    if (method==='POST') {deleted = false; return success({warnings:[]});}
    if (path===recent) {return success({pages:deleted ? [{undo_id:'one',title:page.title}] : []});}
    return success(path.endsWith('stats') ? {counts:{}} : []);
  });
  shell(<Wiki/>);
  const summary = await screen.findByText(/Recently deleted/);
  expect(summary.textContent).toContain('1');
  expect(summary.closest('details')?.open).toBe(false);
  expect(screen.getByRole('table').compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(summary);
  click('Bring back');
  await waitFor(()=>expect(screen.queryByText(/Recently deleted/)).toBeNull());
  expect(request).toHaveBeenCalledWith(expect.objectContaining({method:'POST',path:recent+'/one/restore'}));
});

const check = '/kb/wiki/check';
const toCheck = ['Entropy','Heat','Gas'].map((title,i)=>({
  id:'pg-'+(i+1),title,material:'Lecture '+i,statement:'A single fact '+i+'.',revision:String(i).repeat(64),
}));
function catalog(input: BridgeRequest) {
  if (input.path===check) {return success({pages:toCheck});}
  if (input.path===recent) {return success({pages:[]});}
  if (input.path.endsWith('stats')) {return success({counts:{}});}
  if (input.path.startsWith(check+'/')) {return success({undo_id:input.path.endsWith('2')?'two':null});}
  return success([]);
}

it('offers a check above the table with Later selected, then applies only explicit decisions', async () => {
  request.mockImplementation(catalog);
  shell(<Wiki/>);
  const start = await screen.findByRole('button',{name:'Check pages'});
  expect(start.compareDocumentPosition(screen.getByRole('table')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText('3 pages to check')).toBeTruthy();
  expect(screen.queryByText(/Recently deleted/)).toBeNull();
  fireEvent.click(start);
  expect(screen.getByText('Lecture 1')).toBeTruthy();
  expect(screen.getByText('A single fact 1.')).toBeTruthy();
  expect(screen.getAllByRole('button',{name:'Later',pressed:true})).toHaveLength(3);
  expect(screen.getByRole('button',{name:'Nothing is marked'})).toHaveProperty('disabled',true);
  fireEvent.click(screen.getAllByRole('button',{name:'Keep'})[0]!);
  fireEvent.click(screen.getAllByRole('button',{name:'Delete'})[1]!);
  click('Keep 1, delete 1');
  await waitFor(()=>expect(toast).toHaveBeenCalledWith('«Heat» deleted','ok',expect.objectContaining({label:'Undo'})));
  expect(request.mock.calls.filter(([r])=>r.method==='POST').map(([r])=>[r.path,r.body])).toEqual([
    [check+'/pg-1',{choice:'keep',revision:toCheck[0]?.revision}],
    [check+'/pg-2',{choice:'delete',revision:toCheck[1]?.revision}],
  ]);
  expect(screen.queryByText('A single fact 1.')).toBeNull();
});

it('closes the sheet with Escape, opens a title and hides the offer on other tabs', async () => {
  request.mockImplementation(catalog);
  shell(<Wiki/>);
  fireEvent.click(await screen.findByRole('button',{name:'Check pages'}));
  fireEvent.keyDown(document,{key:'Escape'});
  expect(screen.queryByText('Lecture 1')).toBeNull();
  click('Check pages');
  click('Heat');
  expect(go).toHaveBeenCalledWith('wiki',{p:'pg-2'});
  fireEvent.click(screen.getAllByRole('tab')[2]!);
  expect(screen.queryByText('Check pages')).toBeNull();
  expect(request.mock.calls.every(([r])=>r.method==='GET')).toBe(true);
});

function merging(input: BridgeRequest) {
  if (input.path.endsWith('/merge')) {return success({undo_id:'merged'});}
  if (input.path==='/kb/wiki/paper') {
    const rows = [page,{...page,id:'pg-2',title:'Heat'},{...page,id:'pg-3',title:'Gas'}];
    return success(input.query?.q ? [rows[1]] : rows);
  }
  return catalog(input);
}

it('merges from the check without applying other choices and can undo', async () => {
  request.mockImplementation(merging);
  shell(<Wiki/>);
  fireEvent.click(await screen.findByRole('button',{name:'Check pages'}));
  fireEvent.click(screen.getAllByRole('button',{name:'Keep'})[2]!);
  fireEvent.click(screen.getAllByRole('button',{name:'Merge…'})[0]!);
  expect(screen.getByRole('dialog',{name:'Merge page'})).toBeTruthy();
  expect(screen.getByText('Move everything from «Entropy» into another page. Its name will lead there.')).toBeTruthy();
  expect(screen.getByRole('button',{name:'Merge'})).toHaveProperty('disabled',true);
  await screen.findByRole('radio',{name:'Gas'});
  expect(screen.queryByRole('radio',{name:'Entropy'})).toBeNull();
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'heat'}});
  await waitFor(()=>expect(request).toHaveBeenCalledWith(expect.objectContaining({
    path:'/kb/wiki/paper',query:expect.objectContaining({kind:'concept',q:'heat'}),
  })));
  fireEvent.click(await screen.findByRole('radio',{name:'Heat'}));
  click('Merge');
  await undo();
  expect(toast).toHaveBeenCalledWith('«Entropy» merged into «Heat»','ok',expect.anything());
  expect(request.mock.calls.filter(([r])=>r.method==='POST').map(([r])=>[r.path,r.body])).toEqual([
    ['/kb/wiki/pages/pg-1/merge',{into_id:'pg-2'}],['/kb/wiki/merges/merged/undo',undefined],
  ]);
});

it('offers Merge on the menu and selection bar only for one concept', async () => {
  request.mockImplementation(input=>input.path==='/kb/wiki/paper'
    ? success([page,{...page,id:'note',title:'Memo',kind:'note'}]) : catalog(input));
  shell(<Wiki/>);
  const first = await screen.findByText('Entropy');
  fireEvent.contextMenu(first);
  const menu = screen.getAllByRole('button',{name:'Merge'}).find(b=>b.classList.contains('mi'));
  expect(menu).toBeTruthy();
  fireEvent.click(menu!);
  click('Cancel');
  expect(screen.getByRole('button',{name:'Merge'}).className).toBe('btn ghost sm');
  click('Merge');
  fireEvent.keyDown(document,{key:'Escape'});
  expect(screen.queryByRole('dialog',{name:'Merge page'})).toBeNull();
  fireEvent.click(screen.getByText('Memo'),{metaKey:true});
  expect(screen.queryByRole('button',{name:'Merge'})).toBeNull();
  fireEvent.click(first,{metaKey:true});
  expect(screen.queryByRole('button',{name:'Merge'})).toBeNull();
  expect(request.mock.calls.every(([r])=>r.method==='GET')).toBe(true);
});

it.each(['list','review'])('keeps Undo for pages deleted before a failure in the %s', async source=>{
  request.mockImplementation(input=>{
    if (input.path.endsWith('/pg-2')) {return Promise.reject(new Error('New external edit.'));}
    if (input.path.endsWith('/pg-1')) {return success({...shown,undo_id:'saved'});}
    if (input.path.endsWith('/restore')) {return success({warnings:[]});}
    return catalog(input);
  });
  if (source==='list') {
    shell(<DeletePages ids={['pg-1','pg-2']} close={vi.fn()} onDeleted={vi.fn()}/>);
    click('Delete pages');
  } else {
    shell(<Wiki/>);
    fireEvent.click(await screen.findByRole('button',{name:'Check pages'}));
    for (const choice of screen.getAllByRole('button',{name:'Delete'}).slice(0,2)) {fireEvent.click(choice);}
    click('Delete 2');
  }
  await waitFor(()=>expect(toast).toHaveBeenCalledWith(expect.stringContaining('New external edit.'),
    'error',expect.objectContaining({label:'Undo'})));
  await vi.mocked(toast).mock.calls.at(-1)?.[2]?.onClick();
  expect(request).toHaveBeenCalledWith(expect.objectContaining({path:recent+'/saved/restore'}));
  expect(request.mock.calls.filter(([r])=>r.path.endsWith('/restore'))).toHaveLength(1);
});

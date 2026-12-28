import {act, cleanup, fireEvent, render, renderHook, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {get, go, invalidate, send, toast} from '../core';
import {bytes, catalogDate, sizeOf} from './catalog';
import type {Material} from './catalog';
import Materials from './index';
import Intake, {IntakeWatch} from './Intake';
import {Pending} from './Pending';
import {resetQueue} from './queue';
import {EditDialog, RemovalDialog} from './Controls';
import {useMaterialProgress} from './actions';
import {fromText, importItems, readActive} from './ingestion';

vi.hoisted(()=>{Object.assign(window,{matchMedia:()=>({matches:false,addEventListener(){},removeEventListener(){}}),skazPaper:{},skaz:{}});});
vi.mock('../core',async()=>({
  ...await import('../shared/state'), ...await import('../shared/network'),
  ...await import('../shared/finder'), ...await import('../shared/layers'),
  Icon:()=>null,get:vi.fn(),send:vi.fn(),report:vi.fn(),toast:vi.fn(),notifyResult:vi.fn()
}));
vi.mock('../wiki/Reader',()=>({default:()=> <output>Reader</output>}));
vi.mock('./Halftone',()=>({Halftone:()=>null,HalftoneSymbol:()=>null}));
vi.mock('../shared/AnimalLoader',()=>({AnimalLoader:()=>null}));

const make=(id:string,fields:Partial<Material>={}):Material=>({id,title:id+' title',key:id,kind:'pdf',created_at:'2026-12-09T00:00:00Z',
  folder_id:'fld-inbox',folder_name:'Inbox',source:id+'.pdf',count:4,size:1600,pages:4,duration:null,read:95,wiki:0,
  step:null,progress:null,status:'ready',by:null,year:null,...fields});
const all=[make('a'),make('b',{status:'attention',step:'ingest',issue:'paused',year:2020,year_end:2022})];
const folders=[{id:'fld-inbox',name:'Inbox',material_count:2,system:true},{id:'empty',name:'Empty folder',material_count:0,system:false}];
const catalog='/kb/paper/materials';
async function read(path:string,q:Parameters<typeof get>[1]={}){
  if(path===catalog+'/stats'){return {ready:1,total:2,processing:0,attention:1,failed:0};}
  if(path==='/kb/folders'){return folders.filter(f=>!q.id||f.id===q.id);}
  if(path==='/kb/settings/wiki'){return {auto_add_text:false,auto_add_files_links:true};}
  if(path==='/kb/materials/publication-counts'){return {unknown:1};}
  if(path===catalog){
    const items=all.filter(f=>(!q.status||f.status===q.status)&&(!q.folder_id||q.folder_id===f.folder_id)
      &&(!q.selected||String(q.selected).split(',').includes(f.id))&&(!q.q||f.title.includes(String(q.q))));
    return {more:false,items,total:items.length,counts:{paused:1}};
  }
  if(path.endsWith('/refs')){return {items:[],more:false};}
  throw new Error('unexpected '+path);
}
beforeEach(()=>{
  document.body.innerHTML='<div class="kb-app"><div id="tb-mid"></div><aside class="kb-side__in"></aside></div>';
  go('materials');vi.resetAllMocks();vi.mocked(get).mockImplementation(read);vi.mocked(send).mockResolvedValue({id:null});
  vi.stubGlobal('IntersectionObserver',class {observe(){} disconnect(){}});
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}});
  vi.stubGlobal('CSS',{escape:(s:string)=>s});
  HTMLElement.prototype.scrollIntoView=vi.fn();
});
afterEach(()=>{cleanup();resetQueue();invalidate('');document.body.innerHTML='';vi.useRealTimers();vi.unstubAllGlobals();});
const openIntake=()=>render(<Intake onClose={vi.fn()}/>);
const noteInput=()=>screen.getByLabelText<HTMLTextAreaElement>('Link or any text');
const renameInput=()=>screen.getByLabelText<HTMLInputElement>('Rename material',{selector:'input'});
const remove=()=>screen.getByRole<HTMLButtonElement>('button',{name:'Remove'});
const sel=(s:string)=>document.querySelector<HTMLElement>(s)!;
const row=(id:string)=>sel('[data-row="'+id+'"]');
const referenceIds=()=>Array.from(document.querySelectorAll<HTMLElement>('.m50p__refs .ref'),el=>el.dataset.id);
const show=async()=>{render(<Materials/>);await waitFor(()=>expect(row('a')).toBeTruthy());};
const rename=(id:string)=>{const el=row(id);el.focus();fireEvent.click(el);fireEvent.keyDown(el,{key:'F2'});};

it('keeps the editor bound to the material or folder that opened it',async()=>{
  await show();rename('a');
  fireEvent.change(renameInput(),{target:{value:'draft'}});
  rename('b');expect(renameInput().value).toBe('b title');
  fireEvent.keyDown(sel('[data-id=empty]'),{key:'F2'});
  expect(screen.getByLabelText<HTMLInputElement>('Rename folder',{selector:'input'}).value).toBe('Empty folder');
  expect(send).not.toHaveBeenCalled();
});
it('selects shelf captions and clears the original selection after a range',async()=>{
  await show();fireEvent.click(screen.getByLabelText('Shelf'));
  fireEvent.click(sel('.m50s__t'));
  expect(sel('.m50p__in').dataset.id).toBe('a');
  fireEvent.click(row('b'),{metaKey:true});
  expect(screen.getByText('2 selected')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Clear selection'));
  expect(sel('.m50p__in')).toBeFalsy();
  fireEvent.contextMenu(sel('.m50s__t'));
  expect(sel('[role=menu]')).toBeTruthy();
});
it('separates publication data from progress and retains year options on repeated Apply',async()=>{
  go('materials',{year_from:2000,year_to:2025,include_unknown:'false'});
  await show();
  const table=sel('.mt-table');
  expect(table.textContent).toContain('2020–2022');
  expect(table.textContent).not.toMatch(/No date|Reading|95%|Added|Needs a look/);
  fireEvent.click(screen.getByLabelText('Filter by year',{selector:'button'}));
  fireEvent.click(screen.getByText('Apply'));
  expect(screen.getByRole('switch',{name:/Include materials/}).getAttribute('aria-checked')).toBe('false');
});
it('offers to look for missing dates only where the year filter lets undated materials in',async()=>{
  const publication={year:null,date:null,precision:'unknown',origin:'unknown',evidence_url:null};
  vi.mocked(send).mockResolvedValue({materials:[],unknown_date:[{publication}],unknown_count:1,next_cursor:null});
  await show();
  expect(send).not.toHaveBeenCalled();
  act(()=>go('materials',{year_from:2000,year_to:2025}));
  expect(await screen.findByText('Find dates')).toBeTruthy();
  expect(screen.getByText(/^1 material has no date/)).toBeTruthy();
  fireEvent.click(screen.getByRole('switch',{name:/Include materials/}));
  expect(screen.queryByText('Find dates')).toBeNull();
});
it('updates the entire loaded range on cache invalidation',async()=>{
  let more!:()=>void;
  vi.stubGlobal('IntersectionObserver',class {
    constructor(cb:(e:Array<{isIntersecting:boolean}>)=>void){more=()=>cb([{isIntersecting:true}]);}
    observe(){} disconnect(){}
  });
  let title='tail';
  vi.mocked(get).mockImplementation(async(path,q)=>path===catalog?
    {items:q?.after_id?[make('tail',{title})]:[make('a')],more:!q?.after_id}:read(path,q));
  await show();act(()=>more());await waitFor(()=>expect(row('tail')).toBeTruthy());
  fireEvent.click(row('tail'));title='new';
  act(()=>invalidate('materials'));
  await waitFor(()=>expect(row('tail').textContent).toContain('new'));
  expect(sel('.m50p__in').dataset.id).toBe('tail');
});
it('retries the failed reference cursor and refreshes all 33 references without duplicates',async()=>{
  let more!:()=>void;
  vi.stubGlobal('IntersectionObserver',class {
    constructor(cb:(e:Array<{isIntersecting:boolean}>)=>void){more=()=>cb([{isIntersecting:true}]);}
    observe(){} disconnect(){}
  });
  const refs=Array.from({length:33},(_,i)=>({id:'ref-'+i,title:'Page '+i,kind:'note'}));
  let fail=true;
  vi.mocked(get).mockImplementation(async(path,q)=>{
    if(path!==catalog+'/a/refs'){return read(path,q);}
    expect(q?.limit).toBe(32);
    if(!q?.after_id){return {items:refs.slice(0,32),more:true};}
    expect(q.after_id).toBe('ref-31');
    if(fail){fail=false;throw new Error('Network interrupted');}
    return {items:refs.slice(32),more:false};
  });
  await show();fireEvent.click(row('a'));
  await waitFor(()=>expect(referenceIds()).toHaveLength(32));
  act(()=>more());
  const retry=await screen.findByText('Try again');
  expect(referenceIds()).toHaveLength(32);
  fireEvent.click(retry);
  await waitFor(()=>expect(referenceIds()).toEqual(refs.map(r=>r.id)));
  refs[32]={...refs[32]!,title:'Changed title'};
  act(()=>invalidate('materials'));
  await screen.findByText('Changed title');
  expect(referenceIds()).toEqual(refs.map(r=>r.id));
});
it('requires a current server preview and confirms the exact group and revision',async()=>{
  const preview={revision:'v1',items:all.map(x=>({...x,error:null})),pages_removed:[],pages_changed:[],
    user_notes_kept:1,claims_removed:0,connections_removed:0};
  vi.mocked(send).mockResolvedValue(preview);
  const done=vi.fn();
  render(<RemovalDialog removal={{items:all,done}} close={vi.fn()}/>);
  expect(remove().disabled).toBe(true);
  await waitFor(()=>expect(remove().disabled).toBe(false));
  vi.mocked(send).mockRejectedValueOnce(new Error('stale'));
  act(()=>invalidate('materials'));
  await screen.findByText(/stale/);
  expect(remove().disabled).toBe(true);
  fireEvent.click(screen.getByText('Retry'));
  await waitFor(()=>expect(remove().disabled).toBe(false));
  fireEvent.click(remove());
  await waitFor(()=>expect(done).toHaveBeenCalledOnce());
  expect(send).toHaveBeenCalledWith('POST',catalog+'/delete-confirm',{ids:['a','b'],revision:'v1'});
});
it('retries an unsaved reader position without dropping the high-water mark',async()=>{
  vi.useFakeTimers();
  vi.mocked(send).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({percent:97,position:42});
  const {result}=renderHook(()=>useMaterialProgress('a'));
  await act(async()=>{result.current(97);result.current(42);await vi.advanceTimersByTimeAsync(5000);});
  expect(vi.mocked(send).mock.calls.filter(([method])=>method==='PUT')).toHaveLength(2);
  expect(send).toHaveBeenLastCalledWith('PUT',catalog+'/a/progress',{percent:97,position:42});
});
it('saves a typed single note with one explicit action',async()=>{
  vi.mocked(send).mockResolvedValue({material:make('new')});
  render(<Intake onClose={vi.fn()}/>);
  fireEvent.change(screen.getByLabelText('Link or any text'),{target:{value:'Untitled note'}});
  await waitFor(()=>expect(sel('[data-act=ai-add]')).toHaveProperty('disabled',false));
  fireEvent.click(sel('[data-act=ai-add]'));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('POST','/kb/materials/text',
    {text:'Untitled note',folder_id:'fld-inbox',to_wiki:false}));
});
it('keeps separate Wiki choices for text and direct PDF links',async()=>{
  vi.mocked(send).mockImplementation(async(_,path)=>path.endsWith('duplicate')?{id:null}:{material:make('x')});
  render(<Intake onClose={vi.fn()}/>);
  const field=screen.getByLabelText('Link or any text');
  fireEvent.paste(field,{clipboardData:{getData:()=> 'https://example.org/one.pdf'}});
  await waitFor(()=>expect(sel('[data-act=ai-wiki]').getAttribute('aria-checked')).toBe('true'));
  fireEvent.change(field,{target:{value:'Note'}});fireEvent.keyDown(field,{key:'Enter'});
  fireEvent.click(sel('[data-act=ai-add]'));
  await waitFor(()=>expect(send).toHaveBeenCalledTimes(3));
  expect(vi.mocked(send).mock.calls.slice(1).map(([,path,opts])=>[path,opts && typeof opts==='object' && 'to_wiki' in opts && opts.to_wiki]))
    .toEqual([['/kb/materials/link',true],['/kb/materials/text',false]]);
  expect(fromText('https://example.org/doc.pdf?x=1')[0]?.keep).toMatch(/PDF/);
});
it('separates failed polls from failed imports, retries, and never opens missing entries',async()=>{
  vi.useFakeTimers();vi.mocked(get).mockRejectedValueOnce(new Error('offline'));
  render(<><IntakeWatch/><Pending/></>);
  const item={stage:'reading' as const,key:'x',id:'gone',name:'Missing',folder:'Inbox'};
  await act(async()=>{
    window.dispatchEvent(new CustomEvent('paper:intake-status',{detail:item}));
    await vi.advanceTimersByTimeAsync(30);
  });
  await act(async()=>{
    await vi.advanceTimersByTimeAsync(2600);
  });
  // A failed check is not a failed import: nothing is reported, the next check settles it.
  expect(toast).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async()=>{await vi.advanceTimersByTimeAsync(5100);});
  expect(screen.getByRole('alert').textContent).toContain('no longer available');
  expect(vi.mocked(toast).mock.calls).toEqual([[expect.stringContaining('Missing'),'error',expect.anything()]]);
  const [stored]=await readActive([{...item,id:'b'}]);
  expect(stored?.stage).not.toBe('failed');
});


it('keeps a slow committed rename from closing a new target',async()=>{
  await show();
  let finish!:()=>void;
  vi.mocked(send).mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve;}));
  rename('a');
  fireEvent.change(renameInput(),{target:{value:'new a'}});
  fireEvent.click(screen.getByText('Save'));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('PATCH',catalog+'/a',
    {title:'new a',expected_title:'a title',expected_folder_id:'fld-inbox'}));
  rename('b');
  await act(async()=>finish());
  expect(renameInput().value).toBe('b title');
});

it('retries only the failed move and keeps successful names and warnings',async()=>{
  vi.mocked(send).mockResolvedValueOnce({id:'a',warnings:['Check original']})
    .mockRejectedValueOnce(new Error('Folder changed')).mockResolvedValue({id:'b'});
  render(<EditDialog action={{op:'move',materials:all,destination:{id:'empty',title:'Empty folder'}}}
    onClose={vi.fn()} onDone={vi.fn()}/>);
  fireEvent.click(screen.getByText('Move'));
  await screen.findByText('Retry failed');
  expect(sel('.mt-outcomes').textContent).toMatch(/a title.*Moved.*Check original.*b title.*Folder changed/);
  fireEvent.click(screen.getByText('Retry failed'));
  await waitFor(()=>expect(screen.queryByText('Retry failed')).toBeNull());
  expect(vi.mocked(send).mock.calls.map(([,path])=>path)).toEqual([catalog+'/a',catalog+'/b',catalog+'/b']);
  expect(sel('.mt-outcomes').textContent).toMatch(/a title.*Moved.*b title.*Moved/);
});

it('forecasts only the remaining names after a busy item, requiring confirmation again',async()=>{
  let unlocked=false;
  const previews:Array<Array<string>>=[];
  const commits:Array<Array<string>>=[];
  vi.mocked(send).mockImplementation(async(_,path,body)=>{
    if (!body || typeof body!=='object'|| !('ids' in body)||!Array.isArray(body.ids)) {throw new Error('Missing IDs');}
    const ids=body.ids.map(String);
    (path.endsWith('preview')?previews:commits).push(ids);
    return {revision:'v'+ids.length,items:ids.map(id=>({id,title:id+' title',error:id==='b'&&!unlocked?'busy':null})),
      pages_removed:[],pages_changed:[],reader_marks_removed:2,user_notes_kept:1,claims_removed:2,connections_removed:3};
  });
  render(<RemovalDialog removal={{items:all,done:vi.fn()}} close={vi.fn()}/>);
  await screen.findByText(/2 reader marks removed/);
  fireEvent.click(screen.getByText('Remove 1'));
  await screen.findByText(/a title · Removed/);
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Remove'}).disabled).toBe(true);
  const retry=await screen.findByText('Retry');
  expect(previews).toEqual([['a','b'],['b']]);
  unlocked=true;
  fireEvent.click(retry);
  await waitFor(()=>expect(remove().disabled).toBe(false));
  expect(commits).toEqual([['a','b']]);
  fireEvent.click(remove());
  await screen.findByText(/b title · Removed/);
  expect(commits).toEqual([['a','b'],['b']]);
});

it('does not let an interactive date action or a status row trigger unrelated operations',async()=>{
  await show();
  fireEvent.contextMenu(sel('[data-act=mt-status]'));
  expect(sel('[role=menu]')).toBeFalsy();
  fireEvent.keyDown(sel('.mt-date button'),{metaKey:true,key:'Enter'});
  expect(row('a')).toBeTruthy();
  fireEvent.click(row('b'));
  const inspector=sel('.m50p__in');
  expect(inspector.textContent?.match(/Wiki paused/g)).toHaveLength(1);
  fireEvent.click(screen.getByText('Resume Wiki'));
  expect(send).toHaveBeenCalledWith('POST','/kb/materials/b/ingest');
});

it('keeps the search field local, uses scoped totals, and clears an empty filter',async()=>{
  go('materials',{q:'does-not-exist'});
  await showEmpty();
  expect(sel('.tb-meta').textContent).toMatch(/0 materials/);
  expect(screen.getByText('Search text in all materials')).toBeTruthy();
  fireEvent.click(screen.getByText('Clear filters'));
  await waitFor(()=>expect(row('b')).toBeTruthy());
  expect(screen.getByLabelText<HTMLInputElement>('Search materials').value).toBe('');
  expect(send).not.toHaveBeenCalled();
});
async function showEmpty() {
  render(<Materials/>);
  await screen.findByText('No materials found');
}

it('ignores a late catalog response when switching to an empty folder',async()=>{
  let finish!:(result:unknown)=>void;
  vi.mocked(get).mockImplementation((path,q)=>path===catalog && !q?.folder_id ?
    new Promise(resolve=>{finish=resolve;}):read(path,q));
  render(<Materials/>);
  fireEvent.click(await screen.findByText('Empty folder'));
  await screen.findByText('This folder is empty');
  await act(async()=>finish({items:all,total:2,more:false}));
  expect(screen.getByText('This folder is empty')).toBeTruthy();
  expect(screen.getAllByText('Add material')).toHaveLength(1);
  expect(sel('.tb-meta').textContent).toMatch(/0 materials/);
  expect(row('b')).toBeFalsy();
});

it('retains drafts around duplicate Open, Record instead and clears them on explicit cancel',async()=>{
  vi.mocked(send).mockResolvedValue({id:'a'});
  let dialog=openIntake();
  fireEvent.change(noteInput(),{target:{value:'Prepared'}});
  fireEvent.keyDown(noteInput(),{key:'Enter'});
  fireEvent.paste(noteInput(),{clipboardData:{getData:()=> 'https://example.org/duplicate'}});
  fireEvent.change(noteInput(),{target:{value:'Still typing'}});
  fireEvent.click(await screen.findByText('open it'));
  dialog.unmount();dialog=openIntake();
  expect(noteInput().value).toBe('Still typing');
  expect(screen.getByText('Prepared')).toBeTruthy();
  fireEvent.click(screen.getByText('Record instead'));
  dialog.unmount();dialog=openIntake();
  expect(noteInput().value).toBe('Still typing');
  fireEvent.click(screen.getByText('Cancel'));
  dialog.unmount();openIntake();
  expect(noteInput().value).toBe('');
  expect(screen.queryByText('Prepared')).toBeFalsy();
});

it('shows a failed duplicate check, retries it and prevents importing a duplicate',async()=>{
  vi.mocked(send).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({id:'a'});
  render(<Intake onClose={vi.fn()}/>);
  fireEvent.paste(screen.getByLabelText('Link or any text'),{clipboardData:{getData:()=> 'https://example.org/retry'}});
  fireEvent.click(await screen.findByText('Retry'));
  await screen.findByText('open it');
  expect(sel('[data-act=ai-add]')).toHaveProperty('disabled',true);
  expect(vi.mocked(send).mock.calls.map(([,path])=>path)).toEqual([catalog+'/duplicate',catalog+'/duplicate']);
});

it('cancels queued work without undoing a committed row',async()=>{
  const jobs=new Map<string,WindowEventMap['paper:intake-status']['detail']>();
  const record=(event:WindowEventMap['paper:intake-status'])=>jobs.set(event.detail.key,event.detail);
  window.addEventListener('paper:intake-status',record);
  try {
    vi.mocked(send).mockResolvedValue({material:make('a',{kind:'text'})});
    const work=importItems([...fromText('first'),...fromText('second')],
      {folderId:'fld-inbox',folder:'Inbox',toWiki:false,language:null});
    const second=[...jobs.values()].find(row=>row.name==='second');
    expect(second?.stage).toBe('waiting');
    second?.cancel?.();
    await work;
    expect([...jobs.values()].map(row=>row.stage)).toEqual(['done','rejected']);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {window.removeEventListener('paper:intake-status',record);}
});

it('retains the original file type, accurate units and Russian date precision',()=>{
  const previous=document.documentElement.lang;
  try {
    for (const pages of [2,99,100,101]) {
      expect(sizeOf(make('slide',{source:'design.pptx',pages}))).toBe(pages+' slides');
      expect(sizeOf(make('pdf',{pages}))).toBe(pages+' pp.');
    }
    expect(bytes(17)).toBe('17 B');
    document.documentElement.lang='ru';
    expect(catalogDate(make('d',{year:2020,month:1,day:4,guess:true}))).toMatch(/^около 4 янв.* 2020$/);
    expect(sizeOf(make('s',{source:'story.pptx',pages:101}))).toBe('101 слайд');
    expect(sizeOf(make('s',{source:'story.pptx',pages:12}))).toBe('12 слайдов');
  } finally {document.documentElement.lang=previous;}
});

it('verifies a visually imported document before calling OCR complete',async()=>{
  const states:Array<WindowEventMap['paper:intake-status']['detail']>=[];
  const record=(event:WindowEventMap['paper:intake-status'])=>states.push(event.detail);
  window.addEventListener('paper:intake-status',record);
  try {
    vi.mocked(send).mockResolvedValue({material:make('two',{kind:'pdf'})});
    await importItems(fromText('https://example.org/scan.pdf'),{folderId:'fld-inbox',folder:'Inbox',toWiki:false,language:null});
    const last=states.at(-1);
    expect(last?.stage).toBe('reading');
    if (!last) {throw new Error('Expected a queue row');}
    vi.mocked(get).mockResolvedValue({items:[make('two',{status:'attention',issue:'ocr'})],more:false});
    const [checked]=await readActive([last]);
    expect(checked).toMatchObject({id:'two',stage:'review',info:'Incomplete text'});
  } finally {window.removeEventListener('paper:intake-status',record);}
});

it('invalidates a queued draft when the user switches libraries',async()=>{
  const close=vi.fn();
  render(<Intake onClose={close}/>);
  fireEvent.change(noteInput(),{target:{value:'private in library one'}});
  act(()=>{window.dispatchEvent(new CustomEvent('paper:library-changed'));});
  expect(close).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

async function step(key:string,stage:'waiting'|'saving'|'done'){
  window.dispatchEvent(new CustomEvent('paper:intake-status',{detail:{key,name:key,id:stage==='done'?key:undefined,folder:'Inbox',stage}}));
  await act(async()=>{await new Promise(resolve=>{requestAnimationFrame(resolve);});});
}
it('counts a batch together when its files finish one after another',async()=>{
  render(<IntakeWatch/>);
  await step('one','waiting');await step('two','waiting');
  await step('one','saving');await step('one','done');
  await step('two','saving');await step('two','done');
  await waitFor(()=>expect(toast).toHaveBeenCalled());
  expect(vi.mocked(toast).mock.calls.map(([text])=>text)).toEqual(['2 materials added']);
});

it('tells the result of a batch once and keeps refused files where they were added',async()=>{
  render(<><IntakeWatch/><Pending/></>);
  const rows=[
    {stage:'done',id:'a'},{stage:'duplicate',id:'a'},{stage:'review',id:'b',info:'Wiki paused'},
    {stage:'failed',info:'Damaged PDF'},{stage:'rejected',info:'Unsupported format'},
  ] as const;
  for(const [index,item] of rows.entries()){
    window.dispatchEvent(new CustomEvent('paper:intake-status',{detail:{...item,key:String(index),folder:'Inbox',name:'file '+index}}));
  }
  await screen.findByText('Damaged PDF');
  expect(vi.mocked(toast).mock.calls.map(([text])=>text)).toEqual(['1 material added, 3 need attention']);
  expect(screen.getByText('Unsupported format')).toBeTruthy();
  // A material that exists shows its own state in its row.
  expect(screen.queryByText('Wiki paused')).toBeNull();
  fireEvent.click(screen.getByLabelText('Dismiss file 3'));
  expect(screen.queryByText('Damaged PDF')).toBeNull();
});

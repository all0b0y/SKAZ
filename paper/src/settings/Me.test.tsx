import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { get, go, invalidate, send } from '../core';
import { RequestError } from '../shared/network';
import Me from './Me';

vi.mock('../shared/state',()=>({}));
vi.mock('../reference/core',()=>({anim:vi.fn()}));
vi.mock('../core',async () => {
  const { useData, invalidate } = await import('../shared/network');
  const { Dialog } = await import('../shared/layers');
  return { Dialog, useData, invalidate, get:vi.fn(), send:vi.fn(), go:vi.fn(), report:vi.fn(), toast:vi.fn(), Icon:()=>null,
    formatDate:(value:Date)=>value.toISOString().slice(0,10) };
});

const memory = {enabled:true, episodes:4, waiting:1, problem:null, agent:null,
  facts:[{id:7,kind:'fact',text:'Живёт в Казани.',was:'Живёт в Туле.',said_at:'2026-10-05T10:00:00Z',ends_on:null,
    quote:'теперь живу в Казани',chat_id:'chat-b',chat_title:'Переезд',chats:2}],
  nights:[{id:3,at:'2026-10-06T01:00:00Z',undone:false,changes:[{change:'erased',text:'Купил хлеб.'}]}]};
const original = {id:'entry',revision:4,area:'chat',status:'ready',text:'КЕДР-504',kind:'instruction',
  enabled:true,origin:'user',scoped:false,why:'You added it.'};
const current = {revision:9,status:'ready',enabled:true,chat:true,study:false,personal:true};
const entryPath = '/kb/me/entries/entry';
type EntryPage = {entries:Array<typeof original>; next_offset:number|null};
async function start(options: {
  me?:typeof current;
  item?:typeof original & {snapshot_only?:boolean; depends_on_chat?:boolean};
  history?:Array<unknown>;
  entries?:(offset:number)=>Promise<EntryPage>;
}={}) {
  const item = options.item ?? original;
  vi.stubGlobal('IntersectionObserver',class {
    constructor(private readonly onShow: (items:Array<{isIntersecting:boolean}>) => void) {}
    observe() {this.onShow([{isIntersecting:true}]);}
    disconnect() {}
  });
  vi.mocked(get).mockImplementation(async (path,query) => {
    if (path === '/kb/me') {return {...(options.me ?? current)};}
    if (path === '/kb/me/entries') {return options.entries ? options.entries(Number(query?.offset)) : {entries:[item],next_offset:null};}
    if (path.endsWith('/history')) {return {versions:options.history ?? [item]};}
    if (path === '/kb/settings/chat-history') {return {enabled:true};}
    if (path === '/kb/memory') {return memory;}
    return {...original, text:'Current version',revision:12};
  });
  render(<Me/>);
  fireEvent.click(await screen.findByText(item.text));
}
afterEach(()=>{cleanup(); invalidate('settings:');vi.resetAllMocks();vi.unstubAllGlobals();vi.restoreAllMocks();});

function recovery(pending=false) {
  const failure={...current,status:'recovery_required',revision:0,enabled:false,chat:false,
    recovery_token:pending?null:'d4'.repeat(16),erase_pending:pending};
  vi.mocked(get).mockImplementation(async path=>path==='/kb/me'?{...failure}:{enabled:true});
  render(<div className="kb-app"><Me/></div>);
  return failure;
}

it('keeps chat search independent and permits retry, but not reset, during an unfinished erase',async()=>{
  recovery(true);
  const search=await screen.findByRole('switch',{name:'Search earlier chats'});
  expect(screen.getByText(/erasure is unfinished/i)).toBeTruthy();
  expect(screen.queryByRole('button',{name:/start over/i})).toBeNull();
  await waitFor(()=>expect(search.getAttribute('aria-checked')).toBe('true'));
  fireEvent.click(search);
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PUT','/kb/settings/chat-history',{enabled:false}));
  vi.mocked(send).mockRejectedValueOnce(new RequestError('Pending',503,'erase_pending'));
  fireEvent.click(screen.getByRole('button',{name:'Try again'}));
  expect((await screen.findByRole('alert')).textContent).toMatch(/still being erased/i);
  expect(send).toHaveBeenLastCalledWith('POST','/kb/me/retry');
});

it('confirms a recovery reset from the keyboard, preserving data on Escape and rejecting a stale token',async()=>{
  const state=recovery();
  const keyboard=userEvent.setup();
  const trigger=await screen.findByRole('button',{name:/start over/i});
  trigger.focus();
  await keyboard.keyboard('{Enter}');
  const dialog=await screen.findByRole('dialog');
  expect(dialog.textContent).toMatch(/facts.*episodes.*history/i);
  expect(dialog.textContent).toMatch(/chats stay/i);
  await keyboard.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(send).not.toHaveBeenCalled();
  vi.mocked(send).mockRejectedValueOnce(new RequestError('Stale',409,'stale_revision'));
  await keyboard.keyboard('{Enter}');
  screen.getByRole('button',{name:'Erase'}).focus();
  await keyboard.keyboard('{Enter}');
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/me/recovery/reset',{token:state.recovery_token});
  expect((await screen.findByRole('alert')).textContent).toMatch(/settings changed/i);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('never reuses an open destructive confirmation when a different profile loads',async()=>{
  const state=recovery();
  fireEvent.click(await screen.findByRole('button',{name:/start over/i}));
  await screen.findByRole('dialog');
  state.recovery_token='08'.repeat(16);
  await act(async()=>{window.dispatchEvent(new Event('paper:library-changed'));});
  await screen.findByRole('button',{name:/start over/i});
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('sends the entry version and keeps the draft across a genuine conflict', async()=>{
  vi.mocked(send).mockRejectedValueOnce(new RequestError('Me changed',409,'stale_revision'));
  await start();
  fireEvent.click(screen.getByText('Edit'));
  const edit=screen.getByLabelText('Edit entry');
  fireEvent.change(edit,{target:{value:'ЯСЕНЬ-281'}});
  fireEvent.click(screen.getByText('Save'));
  expect((await screen.findByRole('alert')).textContent).toContain('Current version');
  expect(screen.getByDisplayValue('ЯСЕНЬ-281')).toBe(edit);
  expect(send).toHaveBeenCalledWith('PATCH','/kb/me/entries/entry',{text:'ЯСЕНЬ-281',area:'chat',expected_revision:4});
  fireEvent.click(screen.getByText('Save'));
  await waitFor(()=>expect(send).toHaveBeenLastCalledWith('PATCH','/kb/me/entries/entry',
    {text:'ЯСЕНЬ-281',area:'chat',expected_revision:12}));
});

it('forgets the exact entry and explains the provider history boundary', async()=>{
  await start();
  fireEvent.click(screen.getByText('Forget…'));
  expect(screen.getByText(/Start a new chat/)).toBeTruthy();
  fireEvent.click(screen.getByText('Forget'));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('DELETE','/kb/me/entries/entry',undefined,
    {expected_revision:4}));
});

it('turns the search over earlier chats off without touching Me', async()=>{
  vi.stubGlobal('IntersectionObserver',class {observe() {/* nothing to show */} disconnect() {/* nothing to stop */}});
  vi.mocked(get).mockImplementation(async path => path === '/kb/settings/chat-history' ? {enabled:true}
    : path === '/kb/memory' ? memory : path === '/kb/me' ? {revision:9,status:'ready',enabled:false,chat:true,study:false} : {entries:[],next_offset:null});
  render(<Me/>);
  const control=await screen.findByRole('switch',{name:'Search earlier chats'});
  await waitFor(()=>expect(control.getAttribute('aria-checked')).toBe('true'));
  fireEvent.click(control);
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PUT','/kb/settings/chat-history',{enabled:false}));
});

it('shows what was noted from chats with its proof, forgets it and undoes a night', async()=>{
  await start();
  expect(screen.getByText(/exact copies/i).textContent).toMatch(/personal facts/i);
  expect(screen.getByText(/forget here/i).textContent).toMatch(/what you told me.*search earlier chats/i);
  expect(screen.getByText('4 chats read · 1 waiting')).toBeTruthy();
  fireEvent.click(await screen.findByText('Живёт в Казани.'));
  expect(screen.getByText('You said: “теперь живу в Казани”')).toBeTruthy();
  expect(screen.getByText('Before: Живёт в Туле.')).toBeTruthy();
  fireEvent.click(screen.getByText('Open chat'));
  expect(go).toHaveBeenCalledWith('chats',{c:'chat-b'});
  fireEvent.click(screen.getByText('Forget'));
  await waitFor(()=>expect(send).toHaveBeenCalledWith('DELETE','/kb/memory/facts/7'));
  fireEvent.click(screen.getByText('2026-10-06'));
  expect(screen.getByText('Купил хлеб.')).toBeTruthy();
  fireEvent.click(screen.getByText('Undo'));
  await waitFor(()=>expect(send).toHaveBeenLastCalledWith('POST','/kb/memory/nights/3/undo'));
});

it('turns the memory off by its own switch', async()=>{
  await start();
  const control=screen.getByRole('switch',{name:'Remember from chats'});
  await waitFor(()=>expect(control.getAttribute('aria-checked')).toBe('true'));
  fireEvent.click(control);
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PATCH','/kb/memory',{enabled:false}));
});

it.each(['study','chat'] as const)('explains paused %s learning and lets the user explicitly leave it off',async source=>{
  const previous=source==='study';
  const me={...current,chat:false,study_previous:true,chat_previous:false};
  await start({me});
  const label=source==='study'?'Learn from Study':'Learn from Chat';
  expect(screen.getByRole('switch',{name:label}).getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText(previous?/previously on/i:/previously off/i).textContent).toMatch(/paused/i);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Keep '+label+' off'}));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PUT','/kb/me/learning',
    {expected_revision:me.revision,[source]:false}));
});

it('cancels the add form from the keyboard and returns focus to the button',async()=>{
  await start();
  const trigger=screen.getByRole('button',{name:'Add'});
  const keyboard=userEvent.setup();
  trigger.focus();
  await keyboard.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByLabelText('New entry'));
  await keyboard.keyboard('Unsubmitted{Escape}');
  expect(document.activeElement).toBe(trigger);
  expect(screen.queryByLabelText('New entry')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('does not silently authorize a newer erasure revision and discards drafts when erasure starts',async()=>{
  const me={...current};
  const view=document.createElement('div');
  view.className='kb-app';
  document.body.append(view);
  try {
    await start({me});
    fireEvent.click(screen.getByRole('button',{name:'Add'}));
    fireEvent.change(screen.getByLabelText('New entry'),{target:{value:'Pending deletion'}});
    fireEvent.click(screen.getByRole('button',{name:'Erase…'}));
    me.revision++;
    await act(async()=>invalidate('settings:me'));
    vi.mocked(send).mockRejectedValueOnce(new RequestError('Changed',409,'stale_revision'));
    fireEvent.click(screen.getByRole('button',{name:'Erase'}));
    expect((await screen.findByRole('alert')).textContent).toMatch(/settings changed/i);
    expect(send).toHaveBeenCalledExactlyOnceWith('DELETE','/kb/me/data',undefined,{expected_revision:current.revision});
    expect(screen.queryByLabelText('New entry')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  } finally {view.remove();}
});

it.each([
  [409, 'duplicate_entry', /already in Me/i],
  [409, 'unrecognized', /couldn’t save/i],
  [503, 'recovery_required', /recover/i],
  [404, 'not_found', /removed/i],
] as const)('does not mistake %s %s for a version conflict', async (status,code,description) => {
  await start();
  vi.mocked(send).mockRejectedValueOnce(new RequestError('Localized error',status,code));
  fireEvent.click(screen.getByText('Edit'));
  const edit = screen.getByLabelText('Edit entry');
  fireEvent.change(edit,{target:{value:'Different wording'}});
  fireEvent.click(screen.getByText('Save'));
  expect((await screen.findByRole('alert')).textContent).toMatch(description);
  expect(screen.queryByText(/this entry changed/i)).toBeNull();
  expect(screen.getByDisplayValue('Different wording')).toBe(edit);
  expect(send).toHaveBeenCalledTimes(1);
  expect(vi.mocked(get).mock.calls.some(([path])=>path==='/kb/me/entries/entry')).toBe(false);
  if (status===404) {expect(screen.getByText('Save').hasAttribute('disabled')).toBe(true);}
});

it('keeps the add form open on duplicate and handles stale switches without replay',async()=>{
  await start();
  vi.mocked(send).mockRejectedValueOnce(new RequestError('Already exists',409,'duplicate_entry'));
  fireEvent.click(screen.getByText('Add'));
  fireEvent.change(screen.getByLabelText('New entry'),{target:{value:'New rule'}});
  fireEvent.click(screen.getByText('Save'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/already in Me/);
  expect(screen.getByDisplayValue('New rule')).toBeTruthy();
  fireEvent.click(screen.getByText('Cancel'));
  vi.mocked(send).mockRejectedValueOnce(new RequestError('Conflict',409,'stale_revision'));
  fireEvent.click(screen.getByRole('switch',{name:'Learn from Study'}));
  expect((await screen.findByRole('alert')).textContent).toMatch(/settings changed/i);
  expect(send).toHaveBeenCalledTimes(2);
});

it('preserves Add, focus, selection and area during a stale save, and retries once on request',async()=>{
  const me = {...current};
  const saved = {...original};
  await start({me,item:saved});
  fireEvent.click(screen.getByText('Add'));
  const input = screen.getByLabelText<HTMLTextAreaElement>('New entry');
  fireEvent.change(input,{target:{value:'Prefer SI units.'}});
  fireEvent.change(screen.getByLabelText('Area'),{target:{value:'personal'}});
  input.focus();
  input.setSelectionRange(2,8);
  me.revision++;
  saved.text = 'An unrelated change';
  vi.mocked(send).mockRejectedValueOnce(new RequestError('Changed',409,'stale_revision'));
  fireEvent.click(screen.getByText('Save'));
  await screen.findByText(saved.text);
  expect(screen.getByDisplayValue('Prefer SI units.')).toBe(input);
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart,input.selectionEnd]).toEqual([2,8]);
  expect(screen.getByDisplayValue('Personal profile')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toMatch(/settings changed/i);
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/me/entries',
    {area:'personal',text:'Prefer SI units.',expected_revision:9});
  const button=screen.getByText('Save');
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(()=>expect(screen.queryByLabelText('New entry')).toBeNull());
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith('POST','/kb/me/entries',
    {area:'personal',text:'Prefer SI units.',expected_revision:10});
});

it('drops pending drafts when another editor erases the profile, even at the same revision',async()=>{
  const me={...current,generation:'initial'};
  await start({me});
  fireEvent.click(screen.getByText('Add'));
  fireEvent.change(screen.getByLabelText('New entry'),{target:{value:'Old private draft'}});
  me.generation='replaced';
  await act(async()=>invalidate('settings:me'));
  expect(screen.queryByLabelText('New entry')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('keeps an editing cursor through received list changes and compares a concurrent edit before saving',async()=>{
  const me={...current};
  let saved={...original};
  await start({me,entries:async()=>({entries:[saved],next_offset:null})});
  fireEvent.click(screen.getByText('Edit'));
  const input=screen.getByLabelText<HTMLTextAreaElement>('Edit entry');
  fireEvent.change(input,{target:{value:'Independent draft'}});
  input.focus();
  input.setSelectionRange(3,6);
  me.revision++;
  await act(async()=>invalidate('settings:me'));
  expect(screen.getByDisplayValue('Independent draft')).toBe(input);
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart,input.selectionEnd]).toEqual([3,6]);
  saved={...saved,revision:11,text:'Other editor'};
  me.revision++;
  await act(async()=>invalidate('settings:me'));
  expect((await screen.findByRole('alert')).textContent).toContain('Other editor');
  expect(screen.getByDisplayValue('Independent draft')).toBe(input);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Save'));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PATCH',entryPath,
    {text:'Independent draft',area:'chat',expected_revision:11}));
});

it.each(['practice','personal','chat'])('keeps a scoped %s rule in its original type of location',async area=>{
  await start({item:{...original,area,scoped:true}});
  fireEvent.click(screen.getByText('Edit'));
  const values=screen.getAllByRole<HTMLOptionElement>('option').map(node=>node.value);
  expect(values).toEqual(area==='practice'?['practice']:['chat','personal']);
});

it('keeps a failed draft during background updates and discards it and old pages on profile change',async()=>{
  let settle!: (value:EntryPage)=>void;
  const pending = new Promise<EntryPage>(resolve=>{settle=resolve;});
  const me={...current};
  await start({me,entries:async offset=>offset===0?{entries:[original],next_offset:1}:pending});
  fireEvent.click(screen.getByText('Add'));
  const input=screen.getByLabelText('New entry');
  fireEvent.change(input,{target:{value:'Only profile A'}});
  vi.mocked(send).mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByText('Save'));
  await screen.findByRole('alert');
  me.revision++;
  await act(async()=>invalidate('settings:me'));
  expect(screen.getByDisplayValue('Only profile A')).toBe(input);
  expect(screen.getByRole('alert').textContent).toMatch(/couldn’t save/i);
  vi.mocked(get).mockImplementation(async path=>path==='/kb/me'?current:path==='/kb/me/entries'
    ?{entries:[{...original,text:'Profile B'}],next_offset:null}:path==='/kb/memory'?memory:{enabled:true});
  await act(async()=>{window.dispatchEvent(new Event('paper:library-changed'));});
  await screen.findByText('Profile B');
  await act(async()=>settle({entries:[{...original,text:'Late A'}],next_offset:null}));
  expect(screen.queryByLabelText('New entry')).toBeNull();
  expect(screen.queryByText('Late A')).toBeNull();
  expect(screen.queryByText(original.text)).toBeNull();
});

it.each([true,false])('shows a scoped chat rule and toggles only its own enabled flag (was %s)',async enabled=>{
  await start({item:{...original,enabled,scoped:true}});
  expect(screen.getByText(/this chat only/i)).toBeTruthy();
  const action=screen.getByRole('button',{name:enabled?'Disable':'Enable'});
  const keyboard=userEvent.setup();
  action.focus();
  await keyboard.keyboard('{Enter}');
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PATCH',entryPath,
    {enabled:!enabled,expected_revision:4}));
});

it('requires an explicit declaration before detaching a fully rewritten rule from its chat',async()=>{
  await start({item:{...original,depends_on_chat:true}});
  fireEvent.click(screen.getByText('Edit'));
  const box=screen.getByRole('checkbox',{name:/rewrote/i});
  expect(box.hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByLabelText('Edit entry'),{target:{value:'Use metric units.'}});
  fireEvent.change(screen.getByLabelText('Area'),{target:{value:'personal'}});
  fireEvent.click(box);
  fireEvent.click(screen.getByText('Save'));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PATCH',entryPath,
    {text:'Use metric units.',area:'personal',independent:true,expected_revision:4}));
});

it.each([
  ['practice',true,false,'During revision, let me try first.'],
  ['chat',false,false,'After a discussion branches, offer a recap.'],
  ['chat',false,true,'Avoid dense tables.'],
] as const)('corrects %s observations (scoped %s, reply %s) only in their original area',async(area,scoped,snapshot_only,text)=>{
  const item={...original,kind:'observed',origin:'observed',area,scoped,snapshot_only};
  await start({item});
  if (scoped) {expect(screen.getByText(/this deck only/i)).toBeTruthy();}
  expect(screen.queryByText('Edit')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Correct'}));
  const editor=screen.getByLabelText('Correction');
  expect(editor.textContent).toBe('');
  expect(screen.queryByRole('combobox')).toBeNull();
  fireEvent.change(editor,{target:{value:text}});
  fireEvent.click(screen.getByText('Save'));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('PATCH',entryPath,
    {text,area,expected_revision:4}));
});

it.each(['ok','restore_scope_conflict'] as const)('offers only compatible versions and sends the row revision to restore (%s)', async outcome=>{
  await start({history:[
    original,
    {...original,text:'Earlier',revision:2,restore_allowed:true},
    {...original,text:'Hidden category',area:'personal',revision:1,restore_allowed:false},
  ]});
  if(outcome!=='ok'){vi.mocked(send).mockRejectedValueOnce(new RequestError('Unavailable',409,outcome));}
  fireEvent.click(screen.getByText('History'));
  const restore=await screen.findByRole('button',{name:'Restore'});
  fireEvent.click(restore);
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('POST',entryPath+'/restore',
    {revision:2,expected_revision:4}));
  if(outcome!=='ok'){
    expect((await screen.findByRole('alert')).textContent).toMatch(/different area/i);
    expect(send).toHaveBeenCalledTimes(1);
  }
});

it('uses Unicode code points for profile size, and escaped UTF-8 with formatting for Practice',async()=>{
  await start();
  expect(screen.getByText('Available')).toBeTruthy();
  fireEvent.click(screen.getByText('Add'));
  const input=screen.getByLabelText('New entry');
  fireEvent.change(input,{target:{value:'🍋'.repeat(3601)}});
  expect(screen.getByText(/3601 of 3600 characters/).textContent).toMatch(/shorten by 1/i);
  fireEvent.change(screen.getByLabelText('Area'),{target:{value:'practice'}});
  fireEvent.change(input,{target:{value:'я'.repeat(1195)+'<&'}});
  expect(screen.getByText(/2401 of 2400 bytes/).textContent).toMatch(/shorten by 1/i);
});

it('shows each observation’s changing evidence in revision order even when the titles are identical',async()=>{
  const pattern={...original,kind:'observed',status:'shadow',text:'Trying first',why:'An extra decision.',
    choices:5,sessions:4,created_at:null};
  const earlier={...pattern,why:'A first independent decision.',revision:2,choices:1,sessions:1,
    created_at:'2026-10-02T13:05:01Z'};
  await start({item:pattern,history:[earlier,pattern]});
  fireEvent.click(screen.getByText('History'));
  const [now,before]=await screen.findAllByRole('listitem');
  expect(now?.textContent).toMatch(/Current.*An extra decision.*5 choices.*4 sessions/);
  expect(now?.querySelector('time')).toBeNull();
  expect(before?.textContent).toMatch(/2026-10-02.*A first independent decision.*1 choice.*1 session/);
  expect(screen.queryByRole('button',{name:'Restore'})).toBeNull();
});

it('shows a reply summary without offering non-existent history or restore', async()=>{
  await start({item:{...original,kind:'observed',snapshot_only:true,why:'Two corrections.'}});
  expect(screen.getByText('Two corrections.')).toBeTruthy();
  expect(screen.queryByText('History')).toBeNull();
  expect(screen.queryByText('Restore')).toBeNull();
});

it.each([true,false])('can explain and forget a last-page pattern with both sources off, master %s',async enabled=>{
  const item={...original,id:'observation',revision:7,kind:'observed',status:'not_used',why:'Previous choices.'};
  const pages=vi.fn(async (offset:number)=>offset===0
    ?{entries:[{...original,text:'An unrelated personal note'}],next_offset:1}
    :{entries:[item],next_offset:null});
  await start({item,me:{...current,chat:false,study:false,enabled},entries:pages});
  expect(pages.mock.calls).toEqual([[0],[1]]);
  expect(screen.getByText('Previous choices.')).toBeTruthy();
  expect(screen.queryByText(/^No patterns/)).toBeNull();
  fireEvent.click(screen.getByText('Forget…'));
  fireEvent.click(screen.getByText('Forget'));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('DELETE','/kb/me/entries/observation',undefined,
    {expected_revision:7}));
});

it('does not mark missing later pages as empty, and keeps the first page on retry',async()=>{
  let ok=false;
  await start({entries:async offset=>{
    if (!offset) {return {entries:[original],next_offset:1};}
    if (!ok) {throw new Error('offline');}
    return {entries:[],next_offset:null};
  }});
  const retry=await screen.findByText(/Couldn’t read entries/);
  expect(screen.queryByText(/^No patterns/)).toBeNull();
  ok=true;
  fireEvent.click(retry);
  expect(await screen.findByText(/^No patterns/)).toBeTruthy();
  expect(screen.getAllByText(original.text)).toHaveLength(1);
});

it('ignores history that arrives after a successful Forget',async()=>{
  const me={...current};
  const entries=[original];
  await start({me,entries:async()=>({entries:[...entries],next_offset:null})});
  let resolve!: (result:unknown)=>void;
  vi.mocked(get).mockReturnValueOnce(new Promise(done=>{resolve=done;}));
  fireEvent.click(screen.getByText('History'));
  fireEvent.click(screen.getByText('Back'));
  fireEvent.click(screen.getByText('Forget…'));
  vi.mocked(send).mockImplementationOnce(async()=>{entries.pop();me.revision++;});
  fireEvent.click(screen.getByText('Forget'));
  await waitFor(()=>expect(screen.queryByText(original.text)).toBeNull());
  await act(async()=>resolve({versions:[{...original,text:'Stale contents'}]}));
  expect(screen.queryByText('Stale contents')).toBeNull();
});

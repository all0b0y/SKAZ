import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { go, send } from '../core';
import type { KbMaterial } from '../types';
import { useAnnotations } from './Annotations';
import { ask, ReaderActions } from './Reader';

vi.mock('../core', () => ({
  go:vi.fn(), get:vi.fn(), send:vi.fn(), invalidate:vi.fn(), report:vi.fn(), toast:vi.fn(),
  Icon:()=>null, useData:()=>({data:{annotations:[]}}), Popover:({children}:{children:ReactNode})=><>{children}</>,
  Dialog:({children}:{children:ReactNode})=><div role="dialog">{children}</div>,
}));
vi.mock('../materials/actions',()=>({}));
vi.mock('./ScanGap',()=>({}));
vi.mock('./ReadingNotices',()=>({}));
vi.mock('./SourcePreview',()=>({}));
vi.mock('./data',async original=>({...await original<object>(),copy:vi.fn()}));

const material:KbMaterial = {
  id:'doc',kind:'book',title:'Chapter',version:'a'.repeat(64),status:'ready',created_at:'2026-01-10',
  origin:null,folder_id:'folder',folder_name:'Folder',fragment_count:2,languages:[],translation:null,
  correction_counts:{applied:0,doubtful:0},excluded_count:0,wiki_state:'not_in_wiki',
  wiki:{state:'not_in_wiki',note_page_id:null,concept_count:0,job_id:null,error:null,error_code:null},
  fragments:['📌 First part','Second part'].map((text,seg)=>({
    id:'f'+seg,seg,text,page:2,start_ms:null,end_ms:null,corrections:[],role:'paragraph',speaker:null,index:null,level:null,original_text:null,
  })),
};

afterEach(()=>{
  vi.resetAllMocks();
  window.getSelection()?.removeAllRanges();
});

it('allows manual notes on an empty material without creating a draft job',async()=>{
  const source = {...material,fragments:[],fragment_count:0};
  render(<ReaderActions material={source}/>);
  fireEvent.click(screen.getByText('Create note'));
  expect(screen.queryByText('Generate draft')).toBeNull();
  fireEvent.change(screen.getByLabelText('Note'),{target:{value:'My observation'}});
  expect(send).not.toHaveBeenCalled();
  vi.mocked(send).mockResolvedValueOnce({id:'note',title:'Chapter'});
  fireEvent.click(screen.getByText('Save note'));
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/wiki/notes',
    {sources:['doc'],title:'Chapter',body:'My observation'});
});

it.each(['type','cancel'])('rejects a late generated draft after %s',async mode=>{
  let finish:(value:unknown)=>void=vi.fn();
  vi.mocked(send).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;})).mockResolvedValue(true);
  render(<ReaderActions material={material}/>);
  fireEvent.click(screen.getByText('Create note'));
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Generate draft'));
  await waitFor(()=>expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/materials/doc/note-drafts'));
  if (mode==='cancel') {fireEvent.click(screen.getByText('Cancel draft'));}
  fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Own title'}});
  fireEvent.change(screen.getByLabelText('Note'),{target:{value:'Local edits'}});
  await act(async()=>finish({id:'job',state:'ready',draft:{title:'Generated',body:'Late'}}));
  await waitFor(()=>expect(send).toHaveBeenLastCalledWith('DELETE','/kb/materials/doc/note-drafts/job'));
  expect(screen.getByLabelText<HTMLTextAreaElement>('Note').value).toBe('Local edits');
  expect(screen.getByLabelText<HTMLInputElement>('Title').value).toBe('Own title');
});

it('distinguishes two untitled figures and sends a single human-readable locator',()=>{
  const orientation = {rotate:90,flipX:true,flipY:false} as const;
  const rect={x:.2,y:.25,w:.3,h:.1};
  for (const figure_id of ['fig-2-1','fig-2-2']) {
    ask(material,undefined,{kind:'figure',figure_id,page:2,rect,orientation});
    const action = vi.mocked(go).mock.calls.at(-1)?.[1];
    if (typeof action?.prompt !== 'string' || typeof action.readerAnchor !== 'string') {throw new Error('Missing address');}
    expect(action.prompt.match(/p\. 2/g)).toHaveLength(1);
    expect(action.prompt).toContain(figure_id);
    expect(JSON.parse(action.readerAnchor)).toEqual({kind:'figure',material_id:'doc',version:material.version,figure_id,page:2,rect,orientation});
  }
});

function Mixed({formula}:{formula:boolean}) {
  const marks=useAnnotations(material,()=>{},[{page:2,fragments:material.fragments}]);
  return <div data-testid="body" onMouseUp={e=>marks.selection(e.currentTarget)}>
    <div className="rdr-b"><p data-fragment="f0">📌 First part</p></div>
    <div className="rdr-b"><p data-fragment="f1" data-rendered={formula ? 'true' : undefined}>
      <b>Second</b> part</p></div>
    {marks.overlays}
  </div>;
}

function selectAcross() {
  const root=screen.getByTestId('body');
  const range=document.createRange();
  range.setStart(root.querySelector('p')!.firstChild!,3);
  range.setEnd(root.querySelector('b')!.firstChild!,6);
  Object.defineProperty(range,'getClientRects',{value:()=>[new DOMRect(0,0,60,25)]});
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(root);
}

it('keeps both formatted ranges with Unicode offsets and retries as one operation',async()=>{
  vi.mocked(send).mockRejectedValueOnce(new Error('reply lost')).mockResolvedValueOnce({annotations:[{id:'a'},{id:'b'}]});
  render(<Mixed formula={false}/>);
  selectAcross();
  fireEvent.click(screen.getByText('Ask'));
  const action = vi.mocked(go).mock.calls[0]?.[1];
  if (typeof action?.readerAnchor !== 'string') {throw new Error('Missing address');}
  const ranges = [{fragment_id:'f0',page:2,start:2,end:12},{fragment_id:'f1',page:2,start:0,end:6}];
  expect(JSON.parse(action.readerAnchor).ranges).toEqual(ranges);
  await act(async()=>fireEvent.click(screen.getByText('Keep')));
  const body = vi.mocked(send).mock.calls[0]?.[2];
  expect(body).toEqual({operation:expect.any(String),version:material.version,parts:[
    {anchor:{...ranges[0],quote:'First part'},color:'blue',style:'highlight'},
    {anchor:{...ranges[1],quote:'Second'},color:'blue',style:'highlight'},
  ]});
  await act(async()=>fireEvent.click(screen.getByText('Keep')));
  expect(send).toHaveBeenLastCalledWith('POST','/kb/materials/doc/annotations/batch',body);
  expect(screen.queryByText('Keep')).toBeNull();
});

it('leaves Copy and Ask available on a mixed formula without quietly saving half',()=>{
  render(<Mixed formula/>);
  selectAcross();
  expect(screen.queryByText('Keep')).toBeNull();
  expect(screen.getByLabelText('Copy')).toBeTruthy();
  fireEvent.click(screen.getByText('Ask'));
  expect(go).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

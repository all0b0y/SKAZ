import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import type { BridgeRequest } from '../types';
import { go, invalidate } from '../core';
import { NewTopic, Topics } from './Topics';

const request = vi.hoisted(() => {
  const mock = vi.fn<(input:BridgeRequest)=>ReturnType<typeof success>>();
  vi.stubGlobal('skaz', {request:mock});
  return mock;
});
vi.mock('../core', async () => ({
  ...await import('../shared/network'),
  go:vi.fn(), report:vi.fn(), Icon:()=>null,
  Dialog:({children,title}:PropsWithChildren<{title:string}>) => <div role="dialog" aria-label={title}>{children}</div>,
}));

const success = (data:unknown) => Promise.resolve({ok:true,status:200,data});
const original = {id:'a',name:'Climate',parent_id:null,concepts:3};
const click = (name:string)=>fireEvent.click(screen.getByRole('button',{name}));
const choose = async (name:string)=>fireEvent.click(await screen.findByRole('radio',{name}));
const saved = async ()=>waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());

afterEach(() => {
  cleanup();
  invalidate('wiki:topics');
  vi.clearAllMocks();
});
afterAll(()=>vi.unstubAllGlobals());

it('shows one loading status while topics are pending and replaces it with the empty state', async () => {
  request.mockImplementation(() => success({areas:[],breadcrumbs:[]}));
  render(<Topics/>);
  expect(screen.getByRole('status').textContent).toContain('Loading topics…');
  expect(screen.queryByText('No topics yet.')).toBeNull();
  await screen.findByText('No topics yet.');
  expect(screen.queryByRole('status')).toBeNull();
});

it('J5 groups small topics, opens one and never starts automatic sorting', async () => {
  request.mockImplementation(() => success({areas:Array.from({length:9},(_,i)=>({...original,
    name:'Topic '+i,id:'a'+i,concepts:10-i})),breadcrumbs:[]}));
  render(<Topics/>);
  fireEvent.click(await screen.findByRole('button',{name:/Other/}));
  fireEvent.click(screen.getByRole('button',{name:/Topic 8/}));
  expect(go).toHaveBeenCalledWith('wiki',{topics:1,topic:'a8'});
  expect(request.mock.calls.map(([input])=>input.path)).toEqual(['/kb/explore/map']);
});

it('J5 creates a topic and navigates to the id returned by the server', async () => {
  request.mockImplementation(() => success(original));
  render(<NewTopic/>);
  fireEvent.click(screen.getByRole('button',{name:'New topic'}));
  fireEvent.change(screen.getByRole('textbox'),{target:{value:'  Climate  '}});
  fireEvent.click(screen.getByRole('button',{name:'Save'}));
  await waitFor(()=>expect(go).toHaveBeenCalledWith('wiki',{topics:1,topic:'a'}));
  expect(request).toHaveBeenCalledWith(expect.objectContaining({
    method:'POST',path:'/kb/explore/areas',body:{name:'Climate'},
  }));
});

it('J5 opens existing materials, moves one, renames, merges, then removes only on confirmation', async () => {
  const other = {...original,id:'b',name:'Weather'};
  request.mockImplementation(({path,query})=>{
    if (path === '/kb/explore/map') {
      return success(query?.parent_id ? {areas:[],breadcrumbs:[original]} : {areas:[original,other],breadcrumbs:[]});
    }
    if (path === '/kb/explore/areas/a/materials') {
      return success({materials:[{material_id:'m',title:'Clouds'}],next_cursor:null});
    }
    if (path === '/kb/paper/materials') {return success({items:[{id:'s',title:'Sun'}],more:false});}
    return success(path.endsWith('/merge') ? other : original);
  });
  render(<Topics id="a"/>);
  fireEvent.click(await screen.findByRole('button',{name:'Clouds'}));
  expect(go).toHaveBeenCalledWith('materials',{m:'m'});
  click('Add material');
  await choose('Sun');
  click('Move');
  await saved();
  click('Rename topic');
  fireEvent.change(screen.getByRole('textbox'),{target:{value:'Seasons'}});
  click('Save');
  await saved();
  click('Merge topic');
  await choose('Weather');
  click('Merge');
  await saved();
  expect(go).toHaveBeenLastCalledWith('wiki',{topics:1,topic:'b'});
  click('Delete topic');
  click('Cancel');
  expect(request.mock.calls.some(([input])=>input.method === 'DELETE')).toBe(false);
  click('Delete topic');
  click('Delete');
  await saved();
  const writes = request.mock.calls.map(([input])=>input).filter(input=>input.method !== 'GET');
  expect(writes.map(({method,path,body})=>[method,path,body])).toEqual([
    ['POST','/kb/explore/areas/a/opened',undefined],
    ['PUT','/kb/materials/s/topic',{area_id:'a'}],
    ['PATCH','/kb/explore/areas/a',{name:'Seasons'}],
    ['POST','/kb/explore/areas/a/merge',{into_id:'b'}],
    ['DELETE','/kb/explore/areas/a',undefined],
  ]);
});

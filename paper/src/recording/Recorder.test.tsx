import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Recorder } from './Recorder';

const start=vi.hoisted(()=>vi.fn());
vi.mock('./capture',()=>({begin:start}));
vi.mock('../settings/device',()=>({recordingLevel:vi.fn()}));
vi.mock('../core',()=>({
  api:{},useRoute:()=>({s:'home'}),useLook:()=>({motion:'full'}),
  useData:()=>({data:{id:'a',name:'Notes'}}),invalidate:vi.fn(),report:vi.fn(),toast:vi.fn(),
}));

afterEach(()=>{
  document.querySelector('#kb-rec')?.remove();
  vi.resetAllMocks();
});

it('keeps the recording controls and clock mounted while the capture service responds',async()=>{
  const host=document.createElement('div');
  host.id='kb-rec';
  document.body.append(host);
  let ready!:()=>void;
  let saved!:()=>void;
  const wait=new Promise<void>(resolve=>{ready=resolve;});
  const finish=vi.fn(()=>new Promise<void>(resolve=>{saved=resolve;}));
  start.mockImplementation(async()=>{
    await wait;
    return {material:{material_id:'m1'},elapsed:()=>8,finish};
  });
  render(<Recorder ready/>);
  const record=screen.getByRole('button',{name:'Record'});
  fireEvent(window,new Event('paper:record'));
  expect(screen.getByRole('status',{name:'Starting recording'}).querySelector('.animal-loader')).toBeTruthy();
  expect(record.isConnected).toBe(true);
  await act(async()=>{ready();});
  const clock=await screen.findByRole('timer');
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Stop and save'}));
  expect(screen.getByRole('status',{name:'Saving recording'})).toBeTruthy();
  expect(screen.getByRole('timer')).toBe(clock);
  expect(finish).toHaveBeenCalledWith('stop');
  await act(async()=>{saved();});
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('button',{name:'Record'})).toBeTruthy();
});

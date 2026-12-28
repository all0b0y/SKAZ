import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { KbMaterial, KbPlayback } from '../types';
import Player from './Player';

let playback: KbPlayback;
const saved = vi.fn().mockResolvedValue(true);
vi.mock('../core', () => ({ Icon: () => null, useData: () => ({data:playback}) }));
vi.mock('../materials/actions', () => ({openSource:vi.fn()}));
vi.mock('./Reader', () => ({ReaderActions: () => null}));
vi.mock('./ReadingNotices', () => ({Freshness: () => null}));
vi.mock('./Annotations', () => ({PointMenu: () => null}));
vi.mock('./Clips', async importOriginal => ({
  ...await importOriginal<object>(), useClips: () => ({rows:[], add:saved}),
}));

const youtube = 'https://www.youtube-nocookie.com/embed/abcdefghijk?enablejsapi=1&playsinline=1';
const vk = 'https://vk.com/video_ext.php?oid=-1234&id=5678&js_api=1';

function setup(url?: string) {
  playback = {kind:url ? 'embed' : 'file', url:url ?? 'skaz-media://library/sample?size=1234',
    duration_ms:360_000, chapters:[], stills:'not_allowed', file_state:null, path:null};
  const material: KbMaterial = {
    id:'sample', kind:url ? 'video_link' : 'video', title:'A lesson', status:'ready', created_at:'2026-01-01',
    origin:null, folder_id:'folder', folder_name:'Samples', fragment_count:2, languages:[], translation:null,
    correction_counts:{applied:0,doubtful:0}, excluded_count:0, wiki_state:'not_in_wiki',
    wiki:{state:'not_in_wiki',note_page_id:null,concept_count:0,job_id:null,error:null,error_code:null},
    fragments:[0,200_000].map((start_ms, seg) => ({
      id:String(seg),seg,start_ms,end_ms:start_ms+120_000, text:seg ? 'Second passage' : 'Lengthy passage. '.repeat(75),
      corrections:[],role:'paragraph',index:null,speaker:null,level:null,original_text:null,page:null,
    })),
  };
  const {container} = render(<Player material={material} back={vi.fn()} progress={vi.fn()} />);
  return container;
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {observe() {} disconnect() {}});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  saved.mockClear();
});

function checkFrame(container: HTMLElement, player: Element) {
  const frame = container.querySelector('.m52v__frame')!;
  expect([...frame.children]).toEqual([player]);
  expect(container.querySelector('.m52v__ctl, .m52v__cc, .m52v__big')).toBeNull();
  expect(container.querySelector('.m52v__row')?.previousElementSibling).toBe(frame);
  expect(container.querySelectorAll('.m52v__row button')).toHaveLength(1);
}

async function saveMoment() {
  expect(screen.getByText('03:16–03:46')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Save moment'}));
  expect(saved).toHaveBeenCalledWith(expect.objectContaining({
    target:{kind:'moment', start_ms:196_000, end_ms:226_000},
  }));
  await waitFor(() => expect(screen.queryByText('Save moment')).toBeNull());
}

it('uses native controls, tracks the transcript and saves 3:21 with M without an overlay', async () => {
  const root = setup();
  const video = root.querySelector('video')!;
  expect(video.controls).toBe(true);
  checkFrame(root,video);
  fireEvent.click(screen.getByText('03:20'));
  expect(video.currentTime).toBe(200);
  video.currentTime = 201;
  fireEvent.timeUpdate(video);
  expect(root.querySelector('.m52v__time')?.textContent).toBe('03:21');
  expect(root.querySelector('.m52t [data-on]')?.textContent).toContain('Second passage');
  fireEvent.keyDown(document,{key:'m'});
  checkFrame(root,video);
  await saveMoment();
  expect(root.querySelector('.m52t [data-on]')?.textContent).toContain('Second passage');
});

it('connects only after an explicit action and uses trusted YouTube messages for 3:21', async () => {
  const root = setup(youtube);
  expect(root.querySelector('iframe')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Load YouTube'}));
  const frame = root.querySelector('iframe')!;
  expect(frame.src).toBe(youtube);
  checkFrame(root,frame);
  const notify = (origin:string) => fireEvent(window,new MessageEvent('message',{
    data:{event:'initialDelivery',info:{duration:360,currentTime:201}}, origin, source:frame.contentWindow,
  }));
  notify('https://example.invalid');
  expect(root.querySelector('.m52v__time')?.textContent).not.toBe('03:21');
  notify('https://www.youtube-nocookie.com');
  expect(root.querySelector('.m52v__time')?.textContent).toBe('03:21');
  expect(root.querySelector('.m52t [data-on]')?.textContent).toContain('Second passage');
  fireEvent.click(screen.getByRole('button',{name:'Moment'}));
  checkFrame(root,frame);
  await saveMoment();
});

it('accepts a genuine timing sample even if the ready message has not arrived', () => {
  const root = setup(youtube);
  fireEvent.click(screen.getByRole('button',{name:'Load YouTube'}));
  const frame = root.querySelector('iframe')!;
  fireEvent(window,new MessageEvent('message',{
    data:JSON.stringify({event:'infoDelivery',info:{currentTime:201}}),
    origin:'https://www.youtube-nocookie.com', source:frame.contentWindow,
  }));
  expect(root.querySelector('.m52v__time')?.textContent).toBe('03:21');
});

it('VK has manual time entry and never treats an unknown position as zero', async () => {
  const root = setup(vk);
  fireEvent.click(screen.getByRole('button',{name:'Load VK'}));
  const frame = root.querySelector('iframe')!;
  checkFrame(root,frame);
  expect(root.querySelector('.m52v__time')?.textContent).not.toBe('00:00');
  expect(screen.getByLabelText<HTMLInputElement>('Follow the video').disabled).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'Moment'}));
  const field = screen.getByLabelText('Current time');
  const save = screen.getByRole<HTMLButtonElement>('button',{name:'Save moment'});
  expect(save.disabled).toBe(true);
  for (const value of ['3:61','-1:15','9:00']) {
    fireEvent.change(field,{target:{value}});
    expect(save.disabled).toBe(true);
  }
  fireEvent.change(field,{target:{value:'3:21'}});
  await saveMoment();
});

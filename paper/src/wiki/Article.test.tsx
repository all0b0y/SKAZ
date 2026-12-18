import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { KbMaterial } from '../types';
import Article from './Article';

vi.mock('../core', () => ({ Icon: () => null, Markdown: ({text}: {text: string}) => text, get: vi.fn(), go: vi.fn(),
  useData: () => ({data:undefined}) }));
vi.mock('./Reader', () => ({ReaderActions: () => null}));
vi.mock('./ReadingNotices', () => ({Freshness: () => null,
  useRepeats: () => ({summary:null, known:new Map(), hidden:() => false, fold:() => null, reveal:() => undefined})}));
vi.mock('./Annotations', () => ({AnnotationList: () => null, markedText: (f: {text: string}) => f.text,
  useAnnotations: () => ({tool:'select', byFragment:new Map(), setTool:vi.fn(), setPalette:vi.fn(), color:'yellow',
    selection:vi.fn(), click:vi.fn(), overlays:null, palette:undefined, saveArea:vi.fn()})}));
vi.mock('./Clips', () => ({Area: () => null, ClipCards: () => null, useClips: () => ({rows:[], add:vi.fn()})}));
vi.mock('./ScanGap', () => ({useScanGap: () => ({})}));
vi.mock('./Tools', () => ({Tools: () => null}));
vi.mock('./data', async importOriginal => ({
  ...await importOriginal<object>(), useCatalog: () => ({rows:[], loading:false, error:null, tail:undefined}),
}));

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {observe() {} disconnect() {}});
  vi.stubGlobal('IntersectionObserver', class {observe() {} disconnect() {}});
});

it('reads an audio transcript like an article, with the time of every passage and no player', () => {
  const material: KbMaterial = {
    id:'talk', kind:'audio', title:'A lecture', status:'ready', created_at:'2026-01-01',
    origin:null, folder_id:'folder', folder_name:'Samples', fragment_count:2, languages:[], translation:null,
    correction_counts:{applied:0,doubtful:0}, excluded_count:0, wiki_state:'not_in_wiki',
    wiki:{state:'not_in_wiki',note_page_id:null,concept_count:0,job_id:null,error:null,error_code:null},
    fragments:[0,65_000].map((start_ms, seg) => ({
      id:String(seg),seg,start_ms,end_ms:start_ms+60_000, text:seg ? 'Second passage' : 'First passage',
      corrections:[],role:'paragraph',index:null,speaker:seg ? 'Anna' : null,level:null,original_text:null,page:null,
    })),
  };
  const {container} = render(<Article material={material} back={vi.fn()} progress={vi.fn()} />);

  expect(screen.getByText('First passage')).toBeTruthy();
  expect(screen.getByText('Second passage')).toBeTruthy();
  const marks = [...container.querySelectorAll('.rdr-time')].map(node => node.textContent);
  expect(marks).toEqual(['00:00', 'Anna 01:05']);
  expect(container.querySelector('audio, video, iframe')).toBeNull();
  expect(container.textContent).not.toContain('p. 1');
});

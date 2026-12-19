import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { KbFigures, KbMaterial } from '../types';
import Article from './Article';

let mockFigures: KbFigures | undefined;
vi.mock('../core', () => ({ Icon: () => null, Markdown: ({text}: {text: string}) => text, get: vi.fn(), go: vi.fn(),
  useData: (key: string | null) => ({ data: key?.startsWith('materials:figures:') ? mockFigures : undefined }) }));
vi.mock('./Figure', () => ({
  default: ({ figure }: { figure: { id: string } }) => <div data-testid={`fig-${figure.id}`}>FIG:{figure.id}</div>,
  PageCrop: () => null,
  PageSelection: () => null,
}));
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
  mockFigures = undefined;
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

it('interleaves figures in reading order and hides fragments covered by hidden_segs', async () => {
  const material: KbMaterial = {
    id:'paper1', kind:'pdf', title:'Paper', status:'ready', created_at:'2026-01-01',
    origin:{ type:'file', display_format:'document', url:null, file_name:'paper.pdf' },
    folder_id:'folder', folder_name:'Papers', fragment_count:4, languages:[], translation:null,
    correction_counts:{applied:0,doubtful:0}, excluded_count:0, wiki_state:'not_in_wiki',
    wiki:{state:'not_in_wiki',note_page_id:null,concept_count:0,job_id:null,error:null,error_code:null},
    fragments:[
      { id:'f1', seg:1, text:'Intro above', page:1, start_ms:null, end_ms:null, corrections:[], role:'paragraph', index:null, speaker:null, level:null, original_text:null },
      { id:'f2', seg:2, text:'Garbled cells', page:1, start_ms:null, end_ms:null, corrections:[], role:'paragraph', index:null, speaker:null, level:null, original_text:null },
      { id:'f3', seg:3, text:'Table 1: Summary', page:1, start_ms:null, end_ms:null, corrections:[], role:'paragraph', index:null, speaker:null, level:null, original_text:null },
      { id:'f4', seg:4, text:'Discussion below', page:1, start_ms:null, end_ms:null, corrections:[], role:'paragraph', index:null, speaker:null, level:null, original_text:null },
    ],
  };
  mockFigures = {
    figures: [{
      id:'fig-1-1', page:1, source:'raster', caption:'Table 1: Summary',
      rect:{ x:0.1, y:0.3, w:0.8, h:0.2 }, regions:[{ kind:'table', rect:{ x:0.1, y:0.3, w:0.8, h:0.2 }, label:null }],
      data:null,
      after_seg:1,
      hidden_segs:[2],
    } as never],
  };
  const { container } = render(<Article material={material} back={vi.fn()} progress={vi.fn()} />);
  expect(screen.queryByText('Garbled cells')).toBeNull();
  const fig = await screen.findByTestId('fig-fig-1-1');
  const html = container.innerHTML;
  expect(html.indexOf('Intro above')).toBeLessThan(html.indexOf('FIG:fig-1-1'));
  expect(html.indexOf('FIG:fig-1-1')).toBeLessThan(html.indexOf('Table 1: Summary'));
  expect(html.indexOf('Table 1: Summary')).toBeLessThan(html.indexOf('Discussion below'));
  expect(fig).toBeTruthy();
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { get, send } from '../core';
import { Freshness, useRepeats } from './ReadingNotices';

vi.mock('../core', async () => {
  const { useData, invalidate } = await import('../shared/network');
  return { useData, invalidate, get:vi.fn(), send:vi.fn(), report:vi.fn(), toast:vi.fn() };
});
vi.mock('./data', () => ({materialPath:(id:string) => '/kb/materials/' + id}));
afterEach(() => vi.resetAllMocks());

it('reads local marks, shows each cited page once and dismisses a mark only after the user asks', async () => {
  const mark = {
    material_id:'m1', id:'edition', kind:'new_version', version:'v3', current_version:'v1',
    publication:{date:'2025-12-02'}, actions:['replace_version','keep_marked'], affected_statements:[],
  };
  const retracted = {
    ...mark, id:'withdrawal', kind:'retracted', evidence_label:'Crossref', checked_at:'2025-11-14T12:00:00Z',
    affected_statements:[1,2,3,3].map(n => ({page_id:'p' + n,title:'Citing page ' + n})),
  };
  const dismissed = {...mark,kept_marked:true};
  vi.mocked(get).mockResolvedValueOnce({marks:[mark,retracted]}).mockResolvedValue({marks:[dismissed,retracted]});
  vi.mocked(send).mockResolvedValue({mark:dismissed,ingest_job_id:null});
  render(<Freshness id="m1" />);
  expect(await screen.findByText('Version 3 came out on 2 Dec. Yours is version 1.')).toBeTruthy();
  expect(screen.getByText('Crossref, 14 Nov. Three wiki pages cite it.')).toBeTruthy();
  expect(get).toHaveBeenCalledExactlyOnceWith('/kb/materials/m1/freshness');
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByText('Dismiss')[0]!);
  await waitFor(() => expect(screen.queryByText('Get version 3')).toBeNull());
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/freshness/marks/edition/act',{action:'keep_marked'});
});

it('applies a version action while the refreshed marks are still unavailable', async () => {
  const mark = {
    material_id:'m3', id:'version', kind:'new_version', version:'v4', current_version:'v2',
    publication:{date:null}, actions:['replace_version','keep_marked'], affected_statements:[],
  };
  vi.mocked(get).mockResolvedValueOnce({marks:[mark]}).mockRejectedValue(new Error('offline'));
  vi.mocked(send).mockResolvedValue({mark:{...mark, actions:['keep_marked']}, ingest_job_id:'job'});
  render(<Freshness id="m3" />);
  fireEvent.click(await screen.findByText('Get version 4'));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/freshness/marks/version/act',{action:'replace_version'});
  expect(screen.queryByText('Get version 4')).toBeNull();
  expect(screen.getByText('Dismiss')).toBeTruthy();
});

const fragments = [
  {seg:1,role:'paragraph',text:'Known'}, {seg:2,role:'paragraph',text:'Mixed'},
  {seg:3,role:'paragraph',text:'Known again'},
] as const;

function Document() {
  const repeats = useRepeats('m2',fragments);
  return <>{repeats.summary}{fragments.map((item,i) => <div key={item.seg}>
    {repeats.fold(fragments,i) ?? (!repeats.hidden(item) && <p>{item.text}</p>)}
  </div>)}</>;
}

it('folds separate runs without hiding intervening mixed text and lets either run restore the document', async () => {
  vi.mocked(get).mockResolvedValue({material_id:'m2',status:'checked',percent:70,paragraphs:[1,2,3].map(seg => ({
    fragment_ids:[seg],fully_repeated:seg !== 2,wiki_refs:[],
  }))});
  render(<Document />);
  fireEvent.click(await screen.findByText('Hide what’s known'));
  expect(get).toHaveBeenCalledExactlyOnceWith('/kb/materials/m2/repeats');
  expect(screen.queryByText('Known')).toBeNull();
  expect(screen.getByText('Mixed')).toBeTruthy();
  expect(screen.getAllByText('1 paragraph you already have')).toHaveLength(2);
  fireEvent.click(screen.getAllByText('1 paragraph you already have')[1]!);
  expect(screen.getByText('Known again')).toBeTruthy();
  expect(screen.getByText('Known')).toBeTruthy();
});

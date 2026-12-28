import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { send } from '../core';
import type { KbMaterial } from '../types';
import { useScanGap } from './ScanGap';

vi.mock('../core', () => ({ get: vi.fn(async () => []), send: vi.fn(), invalidate: vi.fn(), toast: vi.fn() }));
vi.mock('../settings/halftone.js', () => ({ halftone: vi.fn() }));
vi.mock('../shared/AnimalLoader', () => ({AnimalLoader: () => null}));

function Reader() {
  const material: KbMaterial = {
    kind: 'pdf', status: 'ready', id: 'doc', title: 'Scans', created_at: '2026-01-01',
    folder_id: 'folder', folder_name: 'Folder', languages: [], wiki_state: 'not_in_wiki',
    wiki: {state:'not_in_wiki',note_page_id:null,concept_count:0,job_id:null,error:null,error_code:null},
    correction_counts: {applied: 0, doubtful: 0}, translation: null, excluded_count: 0, fragment_count: 1,
    origin: {type:'file', url:null, file_name:'scan.pdf', display_format:'document',
      ocr_issues: {'1': 'language', '2': 'timeout', '3': 'blank'}},
    fragments: [{page: 1, id: 'frag-1', seg: 1, start_ms: null, end_ms: null, speaker: null,
      text: 'Original line', index: null, role: 'paragraph', level: null, original_text: null, corrections: []}],
  };
  return useScanGap(material, {figures: []}).gap;
}

it('can recover a partial page, skip blank pages and cancel the selected local job', async () => {
  const job = {id:'job', material_id:'doc', kind:'corrections', state:'running', progress:{}, journal:[]};
  vi.mocked(send).mockResolvedValueOnce(job).mockResolvedValueOnce({...job, state:'interrupted'});
  render(<Reader />);
  expect(screen.getByText(/language is missing/)).toBeTruthy();
  expect(screen.queryByRole('option', {name:'Page 3'})).toBeNull();
  fireEvent.change(screen.getByLabelText('Pages to read'), {target:{value:'1'}});
  expect(screen.queryByText(/timed out/)).toBeNull();
  fireEvent.click(screen.getByRole('button', {name:'Read text'}));
  expect(send).toHaveBeenCalledWith('POST','/kb/materials/doc/recognition-check?page=1');
  fireEvent.click(await screen.findByRole('button', {name:'Stop'}));
  expect(send).toHaveBeenCalledWith('POST','/kb/materials/doc/recognition-check/job/cancel');
  await waitFor(() => expect(screen.queryByRole('button', {name:'Stop'})).toBeNull());
});

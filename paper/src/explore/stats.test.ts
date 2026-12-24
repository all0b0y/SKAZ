import { expect, it } from 'vitest';
import { lastDays, yearColumns } from './stats';
import type { Shown } from './stats';

const paper = (year: number | null, state: Shown['state'], topic_id = 'a', found_at = '2026-12-24T10:00:00'): Shown =>
  ({ work_id: String(year) + state + topic_id, topic_id, title: 'T', year, found_at, state });

it('counts brought and added papers of the last seven days by the local day', () => {
  const now = new Date('2026-12-24T23:30:00');
  const days = lastDays([paper(2024, 'shown'), paper(2023, 'added'), paper(2022, 'compared'), paper(2021, 'dismissed'),
    paper(2020, 'added', 'a', '2026-12-18T00:10:00'), paper(2019, 'added', 'a', '2026-12-17T23:50:00')], now);
  expect(days.map(day => [day.brought, day.added])).toEqual([[1, 1], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [2, 1]]);
  expect(days.at(-1)?.label).toBe('Today');
});

it('keeps six columns up to the newest year and puts everything older in the first', () => {
  const papers = [paper(2025, 'shown'), paper(2020, 'added'), paper(1998, 'shown'), paper(2025, 'compared'), paper(2025, 'compared', 'b'), paper(null, 'shown')];
  const columns = yearColumns(papers);
  expect(columns.map(column => column.label)).toEqual(['≤ 2020', '2021', '2022', '2023', '2024', '2025']);
  expect(columns[0]?.shown).toHaveLength(2);
  expect(columns[5]).toMatchObject({ compared: 2 });
  expect(yearColumns(papers, 'b')[5]).toMatchObject({ compared: 1 });
  expect(yearColumns([paper(2024, 'shown')]).map(column => column.label)).toEqual(['2024']);
  expect(yearColumns([])).toEqual([]);
});

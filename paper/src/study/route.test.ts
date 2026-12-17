import { expect, it } from 'vitest';
import { studyRoute } from './route';

const save = (page_id: string | null) => ({ status: page_id ? 'saved' : 'pending', path: '', page_id } as const);

it('opens a chat-made test like the shelf does, a deck on its page and an unsaved block as it is', () => {
  expect(studyRoute({ id: 'st-1', kind: 'test', save: save('pg-test') })).toEqual({ test: 'pg-test' });
  expect(studyRoute({ id: 'st-2', kind: 'deck', save: save('pg-deck') })).toEqual({ d: 'pg-deck' });
  expect(studyRoute({ id: 'st-3', kind: 'test', save: save(null) })).toEqual({ block: 'st-3' });
});

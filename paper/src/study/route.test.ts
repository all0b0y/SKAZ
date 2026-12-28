import { expect, it } from 'vitest';
import { studyRoute, studyStart } from './route';

const save = (page_id: string | null) => ({ status: page_id ? 'saved' : 'pending', path: '', page_id } as const);

it('opens a chat-made test like the shelf does, a deck on its page and an unsaved block as it is', () => {
  expect(studyRoute({ id: 'st-1', kind: 'test', save: save('pg-test') })).toEqual({ test: 'pg-test' });
  expect(studyRoute({ id: 'st-2', kind: 'deck', save: save('pg-deck') })).toEqual({ d: 'pg-deck' });
  expect(studyRoute({ id: 'st-3', kind: 'test', save: save(null) })).toEqual({ block: 'st-3' });
});

it('starts a chat-made test or a pass through its saved cards from the chat card', () => {
  expect(studyStart({ id: 'st-1', kind: 'test', save: save('pg-test') })).toEqual({ test: 'pg-test' });
  expect(studyStart({ id: 'st-2', kind: 'deck', save: save('pg-deck') })).toEqual({ cards: 'pg-deck' });
  expect(studyStart({ id: 'st-3', kind: 'deck', save: save(null) }, 'chat-1')).toEqual({ block: 'st-3' });
  expect(studyStart({ id: 'st-1', kind: 'test', save: save('pg-test') }, 'chat-1')).toEqual({ test: 'pg-test', c: 'chat-1' });
});

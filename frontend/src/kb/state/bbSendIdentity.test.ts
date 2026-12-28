import { expect, it } from 'vitest';
import { createBbSendIdentity } from './bbSendIdentity';

it('recovers a delivery after renderer restart using only opaque metadata per library', async () => {
  localStorage.clear();
  const message = 'unique user text only in memory';
  const a = createBbSendIdentity(localStorage, () => 'library-a');
  const first = await a.begin('new', message);
  expect(localStorage.length).toBe(1);
  expect(JSON.stringify(localStorage)).not.toContain(message);
  const next = await createBbSendIdentity(localStorage, () => 'library-a').begin('new', message);
  expect(next.id).toBe(first.id);
  const other = await createBbSendIdentity(localStorage, () => 'library-b').begin('new', message);
  expect(other.id).not.toBe(first.id);
  next.finish();
  expect((await a.begin('other', message)).id).not.toBe(first.id);
  other.finish();
  localStorage.clear();
});

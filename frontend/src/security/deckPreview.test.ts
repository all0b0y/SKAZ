import { expect, it } from 'vitest';
import { validateBridgeRequest } from '../../../electron/ipcPolicy';

it('[feature:wiki.deck] restricts If-Match to a single deck preview digest on Create', () => {
  const tag = '"' + 'b'.repeat(64) + '"';
  const create = { method: 'POST', path: '/kb/study/decks', deckTag: tag };
  expect(validateBridgeRequest(create)).toBeNull();
  expect(validateBridgeRequest({ ...create, path: '/kb/study/decks/preview' })).toMatch(/Invalid deck/);
  for (const deckTag of ['*', 'W/' + tag, [tag], tag + ', ' + tag, tag + '\r\nAuthorization: bad']) {
    expect(validateBridgeRequest({ ...create, deckTag })).toMatch(/Invalid deck/);
  }
});

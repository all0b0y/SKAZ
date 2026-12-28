import { describe, expect, it } from 'vitest';
import type { KbNotificationFeed } from '../../api/kb/types.gen';
import { KbClient } from '../api/client';
import { createFakeBridge } from '../test/fakeBridge';
import { createNotificationsStore } from './notifications';
import { WAIT_S } from './poll';

const empty: KbNotificationFeed = { items: [], cursor: 0, unread: 0, requires_action: 0 };

describe('Notifications long poll (QA E4)', () => {
  it('holds a real long poll even while the feed is empty (cursor 0), instead of asking every 3 s', async () => {
    const calls: Array<[number | undefined, number | undefined]> = [];
    let release: (() => void) | undefined;
    const fake = createFakeBridge();
    fake.requestMock.mockImplementation(({ method, path, query }) => {
      if (method !== 'GET' || path !== '/kb/notifications') { throw new Error('Unexpected notifications request'); }
      const after = query?.after;
      const wait = query?.wait;
      if ((after !== undefined && typeof after !== 'number') || (wait !== undefined && typeof wait !== 'number')) {
        throw new Error('Invalid notification poll arguments');
      }
      calls.push([after, wait]);
      const response = { ok: true as const, status: 200, data: empty };
      if (calls.length === 1) { return Promise.resolve(response); }
      // The second request is the long poll: it stays open (the backend holds it up to WAIT_S).
      return new Promise((resolve) => { release = () => resolve(response); });
    });
    const store = createNotificationsStore(new KbClient(fake.bridge));
    const stop = store.getState().start();
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(calls).toEqual([[undefined, undefined], [0, WAIT_S]]);
    stop();
    release?.();
  });
});

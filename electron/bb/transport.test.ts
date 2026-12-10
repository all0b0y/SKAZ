// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkedBbUrl } from './transport';

const base = 'http://127.0.0.1:59123';

describe('bundled bb SDK origin', () => {
  it('accepts only the private HTTP origin and its WebSocket counterpart', () => {
    expect(checkedBbUrl(base, `${base}/api/v1/projects`, 'http:').pathname).toBe('/api/v1/projects');
    expect(checkedBbUrl(base, 'ws://127.0.0.1:59123/ws', 'ws:').pathname).toBe('/ws');
    for (const address of ['http://127.0.0.1:38886/api/v1/projects', 'http://localhost:59123/api/v1/projects',
      'https://127.0.0.1:59123/api/v1/projects', 'http://other@127.0.0.1:59123/api/v1/projects']) {
      expect(() => checkedBbUrl(base, address, 'http:')).toThrow();
    }
    expect(() => checkedBbUrl(base, 'ws://127.0.0.1:59123/other', 'ws:')).toThrow();
  });
});

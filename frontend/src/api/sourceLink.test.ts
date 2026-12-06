import { describe, expect, it } from 'vitest';
import { parseSourceLink } from './sourceLink';

const base = 'skaz://source/lib-0123456789ab/mat-fedcba987654/';
describe('a SKAZ source address is navigation, never an action or an access token', () => {
  it('preserves both identities and the exact segment', () => {
    expect(parseSourceLink(base + '237')).toEqual({ libraryId: 'lib-0123456789ab', materialId: 'mat-fedcba987654', seg: 237 });
  });
  it.each([base + '0', base + '01', base + '1?token=x', base + '1#body', base + '9007199254740992',
    base + '1\n', base.replace('mat-fedcba987654', '..') + '1', 'skaz://settings', base.replace('source', 'send') + '1'])('declines non-canonical input %j', url => {
    expect(parseSourceLink(url)).toBeNull();
  });
});

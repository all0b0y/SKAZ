import { expect, it } from 'vitest';
import type { CapabilityObject } from './capabilityValues';
import { readBbUsage } from './usage';

const size = (usedTokens: number, seq: number): CapabilityObject => ({ type: 'thread/contextWindowUsage/updated', seq,
  data: { contextWindowUsage: { usedTokens, modelContextWindow: 1000, estimated: false } } });
const asked = (text: string, seq: number): CapabilityObject => ({ type: 'client/turn/requested', seq, data: { input: [{ type: 'text', text }] } });

function read(usedTokens: number, events: Array<CapabilityObject>) {
  return readBbUsage({
    async context() { return { usage: { usedTokens, modelContextWindow: 1000, estimated: false } }; },
    events: { async list({ types, limit }) {
      return events.filter(event => types.some(type => type === event.type)).reverse().slice(0, limit);
    } },
  }, 'thread');
}

it('does not show the size from before a compaction as the current one', async () => {
  const full = [asked('Why two tides?', 1), size(830, 2)];
  expect(await read(830, full)).toEqual({ total: null, last: null, context: { usedTokens: 830, windowTokens: 1000 } });
  for (const mark of [[asked('/compact', 3)], [asked('/compact', 3), { type: 'thread/compacted', seq: 4, data: {} }], [asked('/compress', 3)],
    [{ type: 'thread/compacted', seq: 3, data: {} }, asked('And at the poles?', 4)]]) {
    expect(await read(830, [...full, ...mark])).toEqual({ total: null, last: null, context: null, compacted: true });
  }
  expect(await read(210, [...full, asked('/compact', 3), asked('And at the poles?', 4), size(210, 5)]))
    .toEqual({ total: null, last: null, context: { usedTokens: 210, windowTokens: 1000 } });
});

it('treats a zero size as not reported', async () => {
  expect((await read(0, [asked('Why two tides?', 1), size(0, 2)])).context).toBeNull();
});

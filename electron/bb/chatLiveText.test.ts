import { describe, expect, it } from 'vitest';
import { createLiveAssistantText, createLivePackets } from './chatLiveText';

const threadId = 'thread-own';
function event(type: string, seq: number, data: unknown = {}, thread = threadId, turn = 'turn-main') {
  return { type, seq, data, threadId: thread, scope: { kind: 'turn', turnId: turn }, createdAt: 15_000 + seq };
}

const start = (itemId: string, seq: number, kind = 'agentMessage') => event('item/started', seq, { item: { id: itemId, type: kind } });
const delta = (itemId: string, seq: number, text: string) => event('item/agentMessage/delta', seq, { itemId, delta: text });

describe('BB assistant text cursor', () => {
  it('accepts root prose once and excludes foreign, echoed, nested and settled deltas', () => {
    const text = createLiveAssistantText(threadId);
    text.accept(event('turn/started', 1));
    text.accept(start('root', 2));
    expect(text.accept(delta('root', 3, 'One '))).toBe(true);
    expect(text.accept(delta('root', 3, 'One '))).toBe(false);
    text.accept(event('item/started', 4, { item: { type: 'agentMessage', id: 'child', parentToolCallId: 'tool' } }));
    text.accept(delta('child', 5, 'child secret'));
    text.accept(start('echo', 6, 'userMessage'));
    text.accept(delta('echo', 7, 'user echo'));
    text.accept(event('item/agentMessage/delta', 8, { itemId: 'root', delta: 'foreign turn' }, threadId, 'other-turn'));
    text.accept(event('item/agentMessage/delta', 9, { itemId: 'root', delta: 'foreign thread' }, 'other-thread'));
    text.accept(delta('root', 10, 'line'));
    expect(text.snapshot()?.items).toMatchObject([{ text: 'One line', firstSeq: 3, lastSeq: 10 }]);
    text.accept(event('item/completed', 11, { item: { type: 'agentMessage', id: 'root', text: 'One final line' } }));
    text.accept(delta('root', 12, ' late'));
    expect(text.snapshot()?.items).toMatchObject([{ text: 'One final line', completedSeq: 11 }]);
    text.accept(event('turn/completed', 13));
    expect(text.snapshot()).toBeUndefined();
  });

  it('evicts the oldest completed text to keep streaming a long turn', () => {
    const text = createLiveAssistantText(threadId);
    text.accept(event('turn/started', 1));
    for (let i = 0; i < 15; i++) {
      const item = `prose-${i}`;
      text.accept(start(item, 2 + 3 * i));
      text.accept(delta(item, 3 + 3 * i, item));
      text.accept(event('item/completed', 4 + 3 * i, { item: { id: item, type: 'agentMessage', text: item } }));
    }
    expect(text.snapshot()?.items).toHaveLength(12);
    expect(text.snapshot()?.items.at(-1)?.text).toBe('prose-14');
  });
});

it('CH-39 carries the last actual prose time across reconnection and packet boundaries', () => {
  const source = createLiveAssistantText(threadId);
  source.accept(event('turn/started',1));
  source.accept(start('root',2));
  source.accept(delta('root',3,'Hello'));
  source.accept(delta('root',4,'x'.repeat(40_000)));
  source.accept(delta('outside',5,'Not a root'));
  source.accept(event('item/agentMessage/delta',6,{itemId:'root',delta:'foreign'},threadId,'other'));
  const page = source.snapshot()!;
  expect(page.items[0]?.createdAt).toBe(15_003);
  const stamps: Array<number | undefined> = [];
  createLivePackets()(page, chunk => stamps.push(chunk.lastTextAt));
  expect(stamps).toEqual([15_004,15_004]);
  source.published();
  source.accept(delta('root',7,'Done'));
  source.accept(event('item/completed',8,{item:{id:'root',type:'agentMessage'}}));
  expect(source.snapshot()?.lastTextAt).toBe(15_007);
  source.accept(event('turn/started',9));
  source.accept(start('second',10));
  source.accept(event('item/completed',11,{item:{id:'second',type:'agentMessage',text:'New turn'}}));
  expect(source.snapshot()?.lastTextAt).toBe(15_011);
});

it('CH-37 releases all slots for items completed without deltas', () => {
  const text = createLiveAssistantText(threadId);
  text.accept(event('turn/started', 1));
  for (let i = 0; i < 24; i++) {
    const id = 'done-' + i;
    text.accept(start(id, 2 + i * 2));
    text.accept(event('item/completed', 3 + i * 2, { item: { id, type: 'agentMessage', text: 'ok' } }));
  }
  text.accept(start('finish', 50));
  expect(text.accept(delta('finish', 51, 'full'))).toBe(true);
  expect(text.accept(delta('finish', 52, ' text'))).toBe(true);
  expect(text.snapshot()?.items.at(-1)?.text).toBe('full text');
});

it.each([32_767, 32_768, 32_769, 150_000])('CH-36 streams a long item past %i units without truncating Unicode', (size) => {
  const text = createLiveAssistantText(threadId);
  text.accept(event('turn/started', 1));
  text.accept(start('root', 2));
  const prefix = 'a'.repeat(size);
  text.accept(delta('root', 3, prefix));
  expect(text.accept(delta('root', 4, '😌 финиш'))).toBe(true);
  expect(text.snapshot()?.items[0]?.text === prefix + '😌 финиш').toBe(true);
});

it('CH-36 publishes small UTF-16 safe packets and resets the prefix on a corrected final payload', () => {
  const text = createLiveAssistantText(threadId);
  const packets = createLivePackets();
  let rendered = '';
  const receive = () => {
    const page = text.snapshot();
    if (!page) {throw new Error('Missing text');}
    packets(page,packet => {
      for (const item of packet.items) {
        expect(item.text.length).toBeLessThanOrEqual(32_768);
        expect(/[\uD800-\uDBFF]$/u.test(item.text)).toBe(false);
        rendered = rendered.slice(0,item.offset ?? 0) + item.text;
      }
    });
  };
  text.accept(event('turn/started',1));
  text.accept(start('m',2));
  const prefix = 'x'.repeat(32_767) + '🐚' + 'a'.repeat(100_000);
  text.accept(delta('m',3,prefix));
  receive();
  text.accept(delta('m',4,' конец'));
  receive();
  expect(rendered === prefix + ' конец').toBe(true);
  text.accept(event('item/completed',5,{item:{type:'agentMessage',id:'m',text:'corrected'}}));
  receive();
  expect(rendered).toBe('corrected');
});

it('CH-36 releases published prefixes and retains the correct offsets across 20 large deltas and a final replacement', () => {
  const text = createLiveAssistantText(threadId);
  const packets = createLivePackets();
  let rendered = '';
  function emit() {
    const page = text.snapshot();
    if (!page) {throw new Error('Missing text');}
    packets(page, packet => {
      for (const item of packet.items) { rendered = rendered.slice(0,item.offset ?? 0) + item.text; }
    });
    text.published();
    expect(text.snapshot()?.items[0]?.text.length).toBeLessThan(32_768);
  }
  text.accept(event('turn/started',1));
  text.accept(start('m',2));
  for (let i = 0; i < 20; i++) {
    text.accept(delta('m',3+i,'😄'.repeat(20_000)));
    emit();
    expect(rendered.length).toBe((i+1)*40_000);
  }
  text.accept(delta('m',23,' '));
  emit();
  text.accept(delta('m',24,'конец'));
  emit();
  expect(rendered.endsWith(' конец')).toBe(true);
  text.accept(event('item/completed',25,{item:{type:'agentMessage',id:'m',text:'corrected'}}));
  emit();
  expect(rendered).toBe('corrected');
});

import { describe, expect, it } from 'vitest';
import { createLiveAssistantText } from './chatLiveText';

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

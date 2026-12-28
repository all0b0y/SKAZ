import { render, fireEvent, screen, renderHook } from '@testing-library/react';
import { fake } from './fakes';
import { describe, expect, it, vi } from 'vitest';
import { bbChatContent } from '../../../electron/bb/content';
import { BbBackendError } from '../../../electron/bb/backend';
import { readChatPlan } from '../../../electron/bb/chatPlan';
import { Plan, usePlan } from '../composer/Plan';
import { draftStore } from '../composer/drafts';
import { useChangeNotice } from '../chats/undo';

vi.mock('../core', () => ({ Icon: () => null, toast: vi.fn(), invalidate: vi.fn(), report: vi.fn(), go: vi.fn() }));
vi.mock('../chats/model', () => ({ capability: vi.fn() }));
import { invalidate } from '../core';

const session = { libraryId: 'lib', projectId: 'project', hostId: 'host' };
const binding = { library_id: 'lib', project_id: 'project', host_id: 'host', chat_id: 'chat', thread_id: 'thread', provider_id: 'codex' };
const msg = (id: string, seq: number, role: string, text: string) => ({ id, seq, role, created_at: '2026-12-10T11:00:00Z',
  engine: 'codex', model: null, state: 'done', parts: [{ type: 'text', text }], input: null, saved_page_id: null, failure: null });
const page = async () => ({ kind: 'snapshot', source: 'bb', archived: false, older: null, chat: { id: 'chat',
  messages: [msg('q', 1, 'user', 'What is entropy?'), msg('a', 2, 'assistant', 'Disorder.')] } });

describe('save to wiki', () => {
  it('T1 tells why the save was refused', async () => {
    const why = 'A wiki page named “What is entropy?” already exists. Rename the chat or that page, then save again.';
    const request = vi.fn().mockResolvedValueOnce(binding)
      .mockRejectedValueOnce(Object.assign(new BbBackendError(409, 'NAME_TAKEN'), { message: why, code: 'NAME_TAKEN' }));
    const out = await bbChatContent(fake({ op: 'saveAnswer', chatId: 'chat', messageId: 'a' }), fake(page),
      fake({ request }), { getSession: () => session });
    expect(fake<{ message: string }>(out).message).toContain('already exists');
  });
});

const timeline = (maxSeq: number) => ({ maxSeq, pendingTodos: null, timelinePage: { olderCursor: { anchorSeq: 1 } }, rows: [1, 2, 3].flatMap(n => [
  { kind: 'conversation', role: 'user', initiator: 'user', text: 'q' + n, turnId: 't' + n, threadId: 'th', sourceSeqStart: n * 10, id: 'u' + n },
  { kind: 'conversation', role: 'assistant', text: 'a' + n, turnId: 't' + n, threadId: 'th', sourceSeqStart: n * 10 + 1, id: 'a' + n },
]) });
describe('plan', () => {
  it.each(['opencode', 'hermes', 'codex'] as const)('T2 does not re-read the event log on every idle snapshot (%s)', async agent => {
    const list = vi.fn(async ({ beforeSeq }: { beforeSeq: number }) => Array.from({ length: 100 }, (_, i) => ({ threadId: 'th', seq: beforeSeq - 1 - i,
      type: 'item/completed', scope: { kind: 'turn', turnId: 't1' }, data: {} })));
    const history = new Map();
    for (let i = 0; i < 5; i++) {
      await readChatPlan(fake({ events: { list } }), 'th', fake(timeline(2000)), agent, false, history);
    }
    expect(list.mock.calls.length).toBeLessThanOrEqual(10);
  });

  const plan = { agent: 'codex' as const, turnId: 'first', sourceSeq: 7, updated_at: 1, steps: [
    { text: 'Read', status: 'in_progress' as const }, { text: 'Summarize', status: 'pending' as const }] };
  function Editor({ value }: { value?: typeof plan }) {
    const edits = usePlan(value, true, draftStore('switch'));
    return <>{value && <Plan plan={value} rows={edits.rows} set={edits.set} busy waiting={false} stopped={false} />}<output>{edits.message}</output></>;
  }
  it('T3 keeps unsent plan edits while the reopened chat is still loading', () => {
    const first = render(<Editor value={plan} />);
    fireEvent.click(screen.getByRole('button', { name: /^Plan,/ }));
    fireEvent.click(screen.getByLabelText('Reword step 2'));
    fireEvent.change(screen.getByLabelText('Step 2'), { target: { value: 'Abstract' } });
    fireEvent.keyDown(screen.getByLabelText('Step 2'), { key: 'Enter' });
    first.unmount();
    const back = render(<Editor />);
    back.rerender(<Editor value={plan} />);
    expect(back.container.querySelector('output')?.textContent).toContain('Abstract');
  });
});

describe('notices', () => {
  it('T4 refreshes the wiki when an approved «Fix in wiki» is applied', () => {
    const base = { id: 'p1', kind: 'wiki_edit' as const, title: 'Entropy', detail: null, decisions: [], undoable: false,
      wikiFix: { before: 'a', after: 'b', reason: 'r' } };
    const view = renderHook(({ items }) => useChangeNotice('chat', fake(items)), {
      initialProps: { items: [{ ...base, status: 'pending', effect: null as string | null }] } });
    vi.mocked(invalidate).mockClear();
    view.rerender({ items: [{ ...base, status: 'allowed', effect: 'applied' }] });
    expect(invalidate).toHaveBeenCalledWith('wiki');
  });
});

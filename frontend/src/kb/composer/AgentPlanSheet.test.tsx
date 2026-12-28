import { createRef } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { AgentPlan } from '../../api/bbPlan';
import { planChangeNote } from '../../api/bbPlan';
import { createServices, KbServicesProvider } from '../state/context';
import { createFakeBridge } from '../test/fakeBridge';
import { AgentPlanSheet } from './AgentPlanSheet';
import { baseSteps, projectDraft } from './planDraft';

const plan: AgentPlan = { agent: 'codex', updated_at: 1000, sourceSeq: 9, steps: [
  { text: 'Read', status: 'completed' }, { text: 'Count', status: 'in_progress' },
  { text: 'Ask', status: 'pending' }, { text: 'Write', status: 'pending' }, { text: 'Explain', status: 'pending' },
] };

function setup(working = true) {
  const services = createServices(createFakeBridge().bridge, localStorage);
  const state = services.chats.getState();
  const send = vi.fn<typeof state.send>()
    .mockResolvedValue({ ok: true, value: 'a' });
  services.chats.setState({ send });
  const composer = createRef<HTMLDivElement>();
  const view = (chatId: string, data: AgentPlan) => <KbServicesProvider services={services}>
    <div className="ch-dock"><div ref={composer} className="cmp"><div className="cmp__bar">
      <AgentPlanSheet key={chatId} chatId={chatId} plan={data} working={working} waiting={working} composer={composer} />
    </div></div></div>
  </KbServicesProvider>;
  const result = render(view('a', plan));
  return { send, user: userEvent.setup(), show: (chat: string, data = plan) => result.rerender(view(chat, data)) };
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });

it('keeps only unstarted steps editable, stores drafts per chat and sends the change set as steering', async () => {
  const { user, show, send } = setup();
  await user.click(button('Plan, 2 of 5'));
  const dialog = screen.getByRole('dialog', { name: 'Plan' });
  expect(within(dialog).getByRole('list', { name: 'Plan steps' })).toBeVisible();
  expect(within(dialog).getByText('waiting for you')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Remove step [12]/ })).toBeNull();
  await user.click(button('Remove step 3'));
  await user.click(button('Undo'));
  await user.click(button('Remove step 3'));
  await user.click(button('Reword step 3'));
  const field = screen.getByRole('textbox', { name: 'Step 3' });
  await user.clear(field);
  await user.type(field, 'Save CSV{Enter}');
  await user.click(button('Add a step'));
  await user.type(screen.getByRole('textbox', { name: 'New step' }), 'Review{Enter}');
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  show('b');
  expect(button('Plan, 2 of 5')).toBeVisible();
  show('a');
  await user.click(button('Plan, 2 of 5, 3 changes not sent'));
  await user.click(button('Send to agent'));
  expect(send).toHaveBeenCalledTimes(1);
  const [message, , options] = send.mock.calls[0]!;
  expect(options).toMatchObject({ steer: true, draftChatId: 'a' });
  expect(message.text).toContain('Add "Review" after "Explain"');
  expect(planChangeNote(message.text)).toBe('removed 1 step · reworded 1 · added 1');
  expect(screen.getAllByText('sent')).toHaveLength(2);
  show('a', { ...plan, sourceSeq: 10, steps: plan.steps.slice(0, 2).map((s) => ({ ...s, status: 'completed' })) });
  expect(screen.queryByText('sent')).toBeNull();
  expect(button('Plan, done · 2 of 2')).toBeVisible();
  expect(screen.queryByText('Add a step')).toBeNull();
});

it('cancels input, supports Alt+arrows, restores order on discard and sends ordinary messages at rest', async () => {
  const { user, send } = setup(false);
  await user.click(button('Plan, 2 of 5'));
  await user.click(screen.getByText('Ask'));
  await user.keyboard(' later{Escape}');
  expect(screen.getByText('Ask')).toBeVisible();
  fireEvent.keyDown(button('Reword step 3'), { key: 'ArrowUp', altKey: true });
  expect(screen.queryByText('Discard')).toBeNull();
  fireEvent.keyDown(button('Reword step 4'), { key: 'ArrowUp', altKey: true });
  expect(button('Reword step 3').closest('li')).toHaveTextContent('Write');
  await user.click(button('Discard'));
  expect(button('Reword step 3').closest('li')).toHaveTextContent('Ask');
  send.mockResolvedValueOnce({ ok: false, error: 'Offline' });
  await user.click(button('Remove step 5'));
  await user.click(button('Send to agent'));
  expect(send.mock.calls[0]?.[2]?.steer).toBe(false);
  expect(screen.getByRole('alert')).toHaveTextContent('Offline');
  expect(button('Plan, 2 of 4, 1 change not sent')).toBeVisible();
});

it('uses the hover delay, cancels a short hover, and respects a pinned sheet', () => {
  vi.useFakeTimers();
  try {
    setup();
    const trigger = button('Plan, 2 of 5');
    const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
    fireEvent.pointerEnter(trigger); tick(159); fireEvent.pointerLeave(trigger); tick(300);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.pointerEnter(trigger); tick(160);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    fireEvent.pointerLeave(trigger); tick(319);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    tick(1); expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger); fireEvent.pointerLeave(trigger); tick(400);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
  } finally { vi.useRealTimers(); }
});

it('reconciles by position and text without applying a deletion to a step that has started', () => {
  const rows = baseSteps(plan);
  rows[2]!.rm = true;
  rows[3]!.was = 'Write';
  rows[3]!.text = 'Write CSV';
  const advanced: AgentPlan = { ...plan, sourceSeq: 10, steps: plan.steps.map((s, i) => i === 2 ? { ...s, status: 'in_progress' } : s) };
  const next = projectDraft(advanced, { rows, seq: 9 });
  expect(next[2]?.rm).toBeUndefined();
  expect(next[3]?.text).toBe('Write CSV');
});

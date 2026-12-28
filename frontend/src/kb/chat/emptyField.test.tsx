import { describe, expect, it } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';
import { chatMessage } from '../test/fakeKb';

const side = () => screen.getByRole('region', { name: 'Chats' });
const centre = () => screen.getByRole('region', { name: 'Chat' });
const field = () => centre().querySelector('canvas.kb-fx-field');

describe('The Paper home sheet and empty chats', () => {
  it('starts with scope controls, a reference hint and an empty conversation', async () => {
    renderKb({ world: chatWorld() });
    await within(side()).findByRole('region', { name: 'Pinned' });
    expect(centre()).toHaveAttribute('data-home', 'true');
    expect(field()).toBeNull();
    const log = within(centre()).getByRole('log', { name: 'Conversation' });
    expect(log.querySelector('.ch-col')).toBeEmptyDOMElement();
    expect(screen.getByTestId('message-input')).toHaveAttribute('aria-placeholder', 'Ask your library · @ to reference · / for tools');
    expect(screen.getByRole('radiogroup', { name: 'Answer from' })).toBeVisible();
    await userEvent.setup().pointer({ keys: '[MouseLeft]', target: log });
    expect(centre().querySelector('.cmp--home')).toBeInTheDocument();
  });

  it.each([
    ['c2', /What did I miss in lecture 8/],
    ['c3', /Compare regularisation/],
  ] as const)('uses an ordinary composer for an existing empty chat %s', async (id, title) => {
    const user = userEvent.setup();
    const world = chatWorld();
    Object.assign(world.chats.find((c) => c.id === id)!, { messages: [], state: 'idle' });
    renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: title }));
    await within(centre()).findByRole('heading', { name: title });
    expect(centre()).not.toHaveAttribute('data-home');
    expect(centre().querySelector('.cmp')).not.toHaveClass('cmp--home');
    expect(centre().querySelector('.ch-col')).toBeEmptyDOMElement();
    expect(field()).toBeNull();
  });

  it('opens an existing answer in the conversation column with no home controls or field', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const answer = await within(centre()).findByRole('article', { name: 'Answer' });
    expect(answer.closest('.ch-col > .turn')).toBeInTheDocument();
    expect(field()).toBeNull();
    expect(centre().querySelector('.hm-title')).toBeNull();
  });

  it('the first message replaces the home sheet with a question and the live work line', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.hold = true;
    renderKb({ world });
    await within(side()).findByRole('region', { name: 'Pinned' });
    expect(centre().querySelector('.hm-title')).toBeInTheDocument();
    await user.click(screen.getByTestId('message-input'));
    await user.keyboard('What is entropy?{Enter}');
    const question = await within(centre()).findByRole('article', { name: 'Your question' });
    expect(question).toHaveTextContent('What is entropy?');
    expect(centre().querySelector('.turn')?.firstElementChild).toBe(question);
    expect(centre().querySelector('.hm-title')).toBeNull();
    const summary = (await within(centre()).findByRole('timer')).closest<HTMLElement>('.th__sum')!;
    expect(within(summary).getByRole('status')).toBeInTheDocument();
    expect(summary.querySelector('.th__mark--live')).toHaveAttribute('aria-hidden', 'true');
  });

  it('never flashes an empty state or the old background while the first question arrives', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.hold = true;
    renderKb({ world });
    await within(side()).findByRole('region', { name: 'Pinned' });
    const pane = centre();
    const frames: Array<{ placeholder: boolean; field: boolean; question: boolean; home: boolean }> = [];
    const observer = new MutationObserver(() => {
      frames.push({
        placeholder: !!pane.textContent?.includes('No messages yet'),
        field: !!pane.querySelector('.kb-fx-field'),
        question: !!pane.querySelector('.turn [aria-label="Your question"]'),
        home: !!pane.querySelector('.hm-title'),
      });
    });
    observer.observe(pane, { subtree: true, childList: true, attributes: true, characterData: true });
    try {
      await user.click(screen.getByTestId('message-input'));
      await user.keyboard('What is entropy?{Enter}');
      await within(pane).findByRole('article', { name: 'Your question' });
    } finally { observer.disconnect(); }
    expect(frames.some((f) => f.question)).toBe(true);
    expect(frames.filter((f) => f.placeholder || f.field || (f.question && f.home))).toEqual([]);
  });

  it('a model switch into an empty chat inserts a note without a question or work mark', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    Object.assign(world.chats.find((c) => c.id === 'c3')!, { messages: [] });
    const { services } = renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /Compare regularisation/ }));
    await within(centre()).findByRole('heading', { name: /Compare regularisation/ });
    const note = chatMessage('c3-s1', 1, 'system', '2026-10-22T10:00:00Z', [{ type: 'text', text: 'Model changed to Opus' }]);
    act(() => {
      services.chats.setState((s) => {
        const open = s.chats.c3!;
        return { chats: { ...s.chats, c3: { ...open, chat: { ...open.chat!, messages: [note] } } } };
      });
    });
    expect(within(centre()).getByRole('note')).toHaveTextContent('Model changed to Opus');
    expect(within(centre()).queryByRole('article', { name: 'Your question' })).toBeNull();
    expect(within(centre()).queryByRole('timer')).toBeNull();
    expect(field()).toBeNull();
  });

  it('switches from a new chat to old messages without sending a question', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    await within(side()).findByRole('region', { name: 'Pinned' });
    expect(centre().querySelector('.cmp--home')).toBeInTheDocument();
    await user.click(within(side()).getByRole('button', { name: /Why is there a logarithm/ }));
    await within(centre()).findByRole('article', { name: 'Answer' });
    expect(centre().querySelector('.cmp--home')).toBeNull();
    expect(fake.calls.some(({ path, method }) => method === 'POST' && path.endsWith('/messages'))).toBe(false);
  });

  it('the work timer and status mark appear in an existing chat', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.hold = true;
    renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    await within(centre()).findByRole('article', { name: 'Answer' });
    await user.click(screen.getByTestId('message-input'));
    await user.keyboard('And the base of the logarithm?{Enter}');
    const summary = (await within(centre()).findByRole('timer')).closest<HTMLElement>('.th__sum')!;
    expect(within(summary).getByRole('status')).toBeInTheDocument();
    expect(summary.querySelector('.th__mark--live')).toHaveAttribute('aria-hidden', 'true');
    expect(field()).toBeNull();
  });
});

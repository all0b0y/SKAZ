import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';
import { finishAnswer } from '../test/fakeKb';

const side = () => screen.getByRole('region', { name: 'Chats' });
const centre = () => screen.getByRole('region', { name: 'Chat' });
const background = () => centre().querySelector('.kb-fx-field, .kb-chat__backdrop, .kb-fx-backdrop');
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Paper chat background', () => {
  it('keeps the thread in the workspace without a decorative canvas behind it', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const answer = await within(centre()).findByRole('article', { name: 'Answer' });
    const log = within(centre()).getByRole('log', { name: 'Conversation' });
    expect(log.parentElement).toHaveClass('kb-chat__workspace');
    expect(log).toContainElement(answer);
    expect(log).not.toContainElement(screen.getByTestId('message-input'));
    expect(log.querySelector('.th[data-state="done"]')).toBeInTheDocument();
    expect(background()).toBeNull();
  });

  it('keeps both the home sheet and an empty existing chat free of the old backdrop', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    Object.assign(world.chats.find((c) => c.id === 'c3')!, { messages: [] });
    renderKb({ world });
    await within(side()).findByRole('region', { name: 'Pinned' });
    expect(centre().querySelector('.cmp--home')).toBeInTheDocument();
    expect(background()).toBeNull();
    await user.click(within(side()).getByRole('button', { name: /Compare regularisation/ }));
    await within(centre()).findByRole('heading', { name: /Compare regularisation/ });
    expect(centre().querySelector('.cmp--home')).toBeNull();
    expect(background()).toBeNull();
  });

  it('the first answer shows work in the thread, then clears the timer without a background transition', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.hold = true;
    const { fake, services } = renderKb({ world });
    await within(side()).findByRole('region', { name: 'Pinned' });
    await user.click(screen.getByTestId('message-input'));
    await user.keyboard('What is entropy?{Enter}');
    await within(centre()).findByRole('article', { name: 'Your question' });
    const timer = await within(centre()).findByRole('timer');
    expect(timer.closest('.th')).toHaveAttribute('data-state', 'run');
    expect(background()).toBeNull();
    const id = services.chats.getState().currentId!;
    finishAnswer(fake.world, id);
    await act(() => services.chats.getState().load(id));
    await waitFor(() => expect(within(centre()).queryByRole('timer')).toBeNull());
    expect(background()).toBeNull();
  });

  it('submitting a followup preserves the conversation column while the answer is written', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.hold = true;
    const { fake } = renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    await within(centre()).findByRole('article', { name: 'Answer' });
    const before = centre().querySelector('.ch-col');
    expect(before).toBeInTheDocument();
    await user.click(screen.getByTestId('message-input'));
    await user.keyboard('And the base of the logarithm?{Enter}');
    await within(centre()).findByRole('timer');
    expect(centre().querySelector('.ch-col')).toBe(before);
    expect(background()).toBeNull();
    expect(fake.world.pendingAnswers.c1).toBeDefined();
  });

  it('pauses sidebar animation on blur and after 45 seconds without pointer movement', async () => {
    let focused = true;
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
    renderKb({ world: chatWorld() });
    await within(side()).findByRole('region', { name: 'Pinned' });
    const root = document.documentElement;
    expect(side().querySelector('.sl53i[data-k="pulse"]')).toBeInTheDocument();
    vi.useFakeTimers();
    focused = false;
    fireEvent.blur(window);
    expect(root).toHaveAttribute('data-idle');
    fireEvent.pointerMove(document);
    expect(root).toHaveAttribute('data-idle');
    focused = true;
    fireEvent.focus(window);
    expect(root).not.toHaveAttribute('data-idle');
    act(() => vi.advanceTimersByTime(30_000));
    fireEvent.pointerMove(document);
    act(() => vi.advanceTimersByTime(44_999));
    expect(root).not.toHaveAttribute('data-idle');
    act(() => vi.advanceTimersByTime(1));
    expect(root).toHaveAttribute('data-idle');
    fireEvent.pointerMove(document);
    expect(root).not.toHaveAttribute('data-idle');
  });
});

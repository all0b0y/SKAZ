import { describe, expect, it, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';
import { InlineMarkdown } from './Markdown';
import { AnswerMarkdown } from '../ui/AnswerMarkdown';
import { plainText, toBlocks } from './Message';
import { openTarget } from '../state/document';
import { forgetInChat } from '../state/chats';

/** Freeze the clock at 14:00 today (only Date; timers stay real). */
function atMidday() {
  const noon = new Date();
  noon.setHours(14, 0, 0, 0);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(noon);
}
afterEach(() => { vi.useRealTimers(); });

const side = () => screen.getByRole('region', { name: 'Chats' });

const tabOf = () => side().querySelector<HTMLElement>('[data-testid="active-tab"]')!;

const thread = () => screen.getByRole('log', { name: 'Conversation' });

it('[feature:chat.archive] searches the sidebar across open and archived chats and clears it with Escape', async () => {
  const user = userEvent.setup();
  const world = chatWorld();
  world.chats.find((row) => row.id === 'c1')!.archived = true;
  const { fake } = renderKb({ world });
  const search = await within(side()).findByRole('searchbox', { name: 'Search chats' });
  await user.type(search, 'nothing matches this');
  expect(await within(side()).findByText('No chats match.')).toBeInTheDocument();
  await user.clear(search);
  await user.type(search, 'logarithm');
  expect(await within(side()).findByRole('button', { name: /logarithm.*archived/ })).toBeInTheDocument();
  expect(within(side()).queryByRole('region', { name: 'Pinned' })).toBeNull();
  expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'GET', path: '/kb/chats',
    query: expect.objectContaining({ q: 'logarithm' }) }));
  await user.keyboard('{Enter}');
  expect(await screen.findByText('This chat is archived')).toBeInTheDocument();
  await user.click(search);
  await user.keyboard('{Escape}');
  expect(search).toHaveValue('');
  expect(await within(side()).findByRole('region', { name: 'Pinned' })).toBeInTheDocument();
});

it('[feature:chat.archive] keeps archived chats searchable and read-only, then restores the composer', async () => {
  const user = userEvent.setup();
  const { fake } = renderKb({ world: chatWorld() });
  await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
  await user.click(await screen.findByRole('button', { name: /More for “Why is there a logarithm/ }));
  await user.click(await screen.findByRole('menuitem', { name: 'Archive chat' }));
  await screen.findByText('This chat is archived');
  expect(fake.world.chats.find((chat) => chat.id === 'c1')?.archived).toBe(true);
  expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
  await within(side()).findByRole('button', { name: /logarithm.*archived/ });
  await user.click(within(side()).getByRole('button', { name: /^All chats/ }));
  await user.click(await screen.findByRole('searchbox', { name: 'Find in chats' }));
  await user.paste('logarithm');
  const all = within(screen.getByRole('region', { name: 'All chats' }));
  await user.click(await all.findByRole('button', { name: /^Why is there a logarithm/ }));
  await user.click(await screen.findByRole('button', { name: 'Restore' }));
  await screen.findByRole('textbox', { name: 'Message' });
  expect(fake.world.chats.find((chat) => chat.id === 'c1')?.archived).toBe(false);
});

describe('The open chat runs into its window (decisions 24–25)', () => {

  it('switching a chat never remounts the list: the same row nodes stay, only the tab and the current class move', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    const first = await within(side()).findByRole('button', { name: /Why is there a logarithm/ });
    const other = within(side()).getByRole('button', { name: /Seminar questions/ });
    const rowsBefore = [...side().querySelectorAll('[data-tab-key]')];
    await user.click(first);
    expect(first).toHaveClass('is-current');
    expect(tabOf()).toHaveAttribute('data-tab-for', 'c1');
    await user.click(other);
    expect(first.isConnected).toBe(true);
    expect(within(side()).getByRole('button', { name: /Why is there a logarithm/ })).toBe(first);
    expect([...side().querySelectorAll('[data-tab-key]')]).toEqual(rowsBefore);
    expect(first).not.toHaveClass('is-current');
    expect(other).toHaveClass('is-current');
    expect(other).toHaveAttribute('aria-current', 'page');
    expect(side().querySelectorAll('[data-testid="active-tab"]')).toHaveLength(1);
    expect(tabOf()).toHaveAttribute('data-tab-for', 'c7');
  });

  it('only an existing chat in the centre is bridged: All chats and an expanded document do not', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: chatWorld() });
    await within(side()).findByRole('button', { name: /Why is there a logarithm/ });
    expect(tabOf()).toHaveAttribute('hidden');
    expect(side().querySelector('.kb-side__scroll button[aria-label="New chat"]')).toBeNull();
    await user.click(within(side()).getByRole('button', { name: /Why is there a logarithm/ }));
    act(() => services.ui.getState().openDocument({ type: 'material', id: 'm3' }));
    expect(tabOf()).toHaveAttribute('data-tab-for', 'c1');
    act(() => services.ui.getState().toggleDocExpanded());
    expect(tabOf()).toHaveAttribute('hidden');
    act(() => services.ui.getState().toggleDocExpanded());
    expect(tabOf()).toHaveAttribute('data-tab-for', 'c1');
    await user.click(within(side()).getByRole('button', { name: /^All chats/ }));
    expect(tabOf()).toHaveAttribute('hidden');
    expect(side().querySelector('.kb-chatrow.is-current')).toBeNull();
  });

  it('one «open chat» condition (FIX1 R5): class, aria-current and the mark agree; an expanded document closes it', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: chatWorld() });
    await within(side()).findByRole('button', { name: /What did I miss in lecture 8/ });
    expect(side().querySelector('.kb-side__scroll button[aria-label="New chat"]')).toBeNull();
    expect(tabOf()).toHaveAttribute('hidden');
    const working = within(side()).getByRole('button', { name: /What did I miss in lecture 8/ });
    await user.click(working);
    expect(working).toHaveClass('is-current');
    expect(working).toHaveAttribute('aria-current', 'page');
    // The open chat shows no mark: the thread shows the work.
    expect(within(working).queryByRole('img', { name: 'answering' })).toBeNull();
    act(() => services.ui.getState().openDocument({ type: 'material', id: 'm3' }));
    act(() => services.ui.getState().toggleDocExpanded());
    // The document takes the centre: no chat is open, so no row claims it and the mark is back.
    expect(tabOf()).toHaveAttribute('hidden');
    expect(working).not.toHaveClass('is-current');
    expect(working).not.toHaveAttribute('aria-current');
    expect(within(working).getByRole('img', { name: 'answering' })).toBeInTheDocument();
    act(() => services.ui.getState().toggleDocExpanded());
    expect(working).toHaveClass('is-current');
    expect(within(working).queryByRole('img', { name: 'answering' })).toBeNull();
  });

  it('the thread follows the direction of the switch; the title crossfades; the same chat plays nothing', async () => {
    const user = userEvent.setup();
    const played: Array<{ el: Element; frames: Array<Keyframe> }> = [];
    const proto = HTMLElement.prototype;
    const animate = Object.getOwnPropertyDescriptor(proto, 'animate');
    Object.defineProperty(proto, 'animate', { configurable: true, writable: true, value: function animate(this: HTMLElement, frames: Array<Keyframe>) {
      played.push({ el: this, frames });
      return { cancel() {}, finish() {}, onfinish: null };
    } });
    try {
      renderKb({ world: chatWorld() });
      const lower = await within(side()).findByRole('button', { name: /Seminar questions/ });
      const upper = within(side()).getByRole('button', { name: /Why is there a logarithm/ });
      const threadMoves = () => played.flatMap((p) => p.el === thread() ? [p.frames[0]] : []);
      await user.click(upper);
      played.length = 0;
      await user.click(lower);
      expect(threadMoves()).toEqual([{ opacity: 0, transform: 'translateY(12px)' }]);
      const title = screen.getByRole('region', { name: 'Chat' }).querySelector('h1')!;
      expect(played.some((p) => p.el === title && JSON.stringify(p.frames) === JSON.stringify([{ opacity: 0 }, { opacity: 1 }]))).toBe(true);
      played.length = 0;
      await user.click(upper);
      expect(threadMoves()).toEqual([{ opacity: 0, transform: 'translateY(-12px)' }]);
      played.length = 0;
      await user.click(upper);
      expect(threadMoves()).toEqual([]);
    } finally {
      if (animate) { Object.defineProperty(proto, 'animate', animate); }
      else { Reflect.deleteProperty(proto, 'animate'); }
    }
  });
});

describe('Chats in the side panel', () => {
  it('omits the duplicate header search while keeping New chat, global search and All chats search', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    await within(side()).findByRole('button', { name: /^All chats/ });
    expect(within(side()).queryByRole('button', { name: 'Find in chats' })).toBeNull();
    expect(within(side()).getByRole('button', { name: 'New chat' })).toBeInTheDocument();
    expect(within(side()).queryByRole('button', { name: 'New' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    await user.click(within(side()).getByRole('button', { name: /^All chats/ }));
    const all = await screen.findByRole('region', { name: 'All chats' });
    expect(within(all).getByRole('searchbox', { name: 'Find in chats' })).toBeInTheDocument();
  });

  it('pinned first, then by date, a few only, "All chats · N"; answering and new-answer marks are still', async () => {
    atMidday(); // day groups (Today / Yesterday) must not depend on when the suite runs
    renderKb({ world: chatWorld() });
    const panel = side();
    const pinned = await within(panel).findByRole('region', { name: 'Pinned' });
    expect(within(pinned).getAllByRole('button').map((b) => b.textContent)).toEqual(['Exam preparation for ML', 'Entropy across folders']);
    const today = within(panel).getByRole('region', { name: 'Today' });
    expect(within(today).getByRole('button', { name: /What did I miss in lecture 8/ })).toBeInTheDocument();
    expect(within(today).getByRole('img', { name: 'answering' })).toBeInTheDocument();
    expect(within(today).getByRole('img', { name: 'new answer' })).toBeInTheDocument();
    expect(within(panel).getByRole('region', { name: 'Yesterday' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'All chats · 7' })).toBeInTheDocument();
    // No blinking: the marks have no animation class.
    expect(panel.querySelector('.kb-chatmark--answering')?.className).not.toMatch(/pulse|blink/);
  });

  it('U2: the sources under an answer start folded to one line; opening them is kept after a restart', async () => {
    const user = userEvent.setup();
    const first = renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    let answer = await within(screen.getByRole('region', { name: 'Chat' })).findByRole('article', { name: 'Answer' });
    const toggle = within(answer).getByRole('button', { name: 'Sources · 3' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(answer).queryByRole('group', { name: 'Sources' })).toBeNull();
    // The footnote numbers in the text stay usable while the list is folded.
    expect(within(answer).getAllByRole('button', { name: 'Source 1: Lecture 5' }).length).toBeGreaterThan(0);
    const before = first.fake.calls.length;
    await user.click(toggle);
    expect(within(answer).getByRole('group', { name: 'Sources' })).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(first.fake.calls.slice(before)).toEqual([]); // folding asks nothing of the backend
    first.unmount();

    renderKb({ world: chatWorld(), keepStorage: true });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    answer = await within(screen.getByRole('region', { name: 'Chat' })).findByRole('article', { name: 'Answer' });
    expect(within(answer).getByRole('button', { name: 'Sources · 3' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(answer).getByRole('group', { name: 'Sources' })).toBeInTheDocument();
  });

  it('opens a chat: the answer with page and source chips, the connection folded, the tool trail folded', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    expect(await within(centre).findByRole('heading', { name: 'Why is there a logarithm in the loss?' })).toBeInTheDocument();
    const answer = await within(centre).findByRole('article', { name: 'Answer' });
    expect(within(answer).getByText('Shannon entropy').tagName).toBe('STRONG');
    // Page chips are shapes with an icon and a label, not colour only.
    await user.click(within(answer).getAllByRole('button', { name: 'Wiki page: Entropy' })[0]!);
    expect(openTarget(services.ui.getState())).toMatchObject({ type: 'page', id: 'p-entropy' });
    // A source is a footnote number (v42 A); its popup opens the material at the quote.
    expect(within(answer).queryByRole('button', { name: /^Recording: / })).not.toBeInTheDocument();
    await user.click(within(answer).getAllByRole('button', { name: 'Source 1: Lecture 5' })[0]!);
    const pop = await screen.findByRole('dialog', { name: 'Lecture 5' });
    expect(within(pop).getByText('44:00')).toBeInTheDocument();
    await user.click(within(pop).getByRole('button', { name: /^Open at fragment/ }));
    expect(openTarget(services.ui.getState())).toMatchObject({ type: 'material', id: 'm5', seg: 3 });
    // The answer ends with its sources, each once, numbered in order of appearance (connection included).
    await user.click(within(answer).getByRole('button', { name: 'Sources · 3' }));
    const sources = within(answer).getByRole('group', { name: 'Sources' });
    expect(within(sources).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Source 1: Lecture 5', 'Source 2: Lecture 8', 'Source 3: Textbook: Information theory, ch. 2']);
    expect(screen.getByRole('complementary', { name: 'Document' })).toBeInTheDocument();

    const pill = within(answer).getByRole('button', { name: /Connection · 3 folders/ });
    expect(pill).toHaveAttribute('aria-expanded', 'false');
    await user.click(pill);
    const rows = within(answer).getByRole('list', { name: 'Connection across folders' });
    expect(within(rows).getByText('S = k·ln W')).toBeInTheDocument();
    // Connection rows use the answer's numbers: Lecture 5 is 1 here as in the text.
    expect(within(rows).getAllByRole('button', { name: /^Source / }).map((b) => b.textContent)).toEqual(['2', '3', '1']);
    expect(within(rows).getByText('Agent inference:')).toBeInTheDocument();
    expect(within(answer).getByRole('button', { name: '1 tool call' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('a question shows the moment it is sent, before the backend answers; no copy is left after (bug 7)', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    await within(centre).findByRole('article', { name: 'Answer' });
    const real = fake.requestMock.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    fake.requestMock.mockImplementation(async (req) => {
      if (req.method === 'POST' && /\/messages$/.test(req.path)) { await held; }
      return real(req);
    });
    const input = screen.getByTestId('message-input');
    await user.click(input);
    await user.keyboard('Is it the same as KL?');
    const before = within(centre).getAllByRole('article', { name: 'Your question' }).length;
    await user.keyboard('{Enter}');
    // Shown while the request is still held: your message, and an answer that is starting.
    const mine = within(centre).getAllByRole('article', { name: 'Your question' });
    expect(mine).toHaveLength(before + 1);
    expect(mine.at(-1)).toHaveTextContent('Is it the same as KL?');
    expect(input).toHaveTextContent('');
    release?.();
    await waitFor(() => expect(within(centre).getAllByRole('article', { name: 'Your question' })).toHaveLength(before + 1));
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'POST' && /\/messages$/.test(c.path))).toBe(true));
    // No copy is left behind once the backend's own arrives.
    await waitFor(() => expect(within(centre).getAllByRole('article', { name: 'Your question' }).filter((a) => a.textContent?.includes('Is it the same as KL?'))).toHaveLength(1));
  });

  it('a refused question leaves the chat and comes back into the field (bug 7)', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    await within(centre).findByRole('article', { name: 'Answer' });
    const real = fake.requestMock.getMockImplementation()!;
    fake.requestMock.mockImplementation(async (req) => {
      if (req.method === 'POST' && /\/messages$/.test(req.path)) { throw new Error('Codex is signed out.'); }
      return real(req);
    });
    const before = within(centre).getAllByRole('article', { name: 'Your question' }).length;
    const input = screen.getByTestId('message-input');
    await user.click(input);
    await user.keyboard('Is it the same as KL?{Enter}');
    await waitFor(() => expect(input).toHaveTextContent('Is it the same as KL?'));
    expect(within(centre).getAllByRole('article', { name: 'Your question' })).toHaveLength(before);
    expect(await screen.findByText(/signed out/)).toBeInTheDocument();
  });

  it('sends a question in a new chat; the answer arrives and the list moves it to the top', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    await within(side()).findByRole('region', { name: 'Pinned' });
    const input = screen.getByTestId('message-input');
    await user.click(input);
    await user.keyboard('What is entropy?');
    await user.keyboard('{Enter}');
    const centre = screen.getByRole('region', { name: 'Chat' });
    expect(await within(centre).findByRole('article', { name: 'Your question' })).toHaveTextContent('What is entropy?');
    await waitFor(() => expect(within(centre).getByRole('article', { name: 'Answer' })).toHaveTextContent('Cross-entropy is Shannon entropy'));
    expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/kb/chats')).toBe(true);
    const sent = fake.calls.find((c) => c.method === 'POST' && /\/messages$/.test(c.path));
    expect(sent?.body).toMatchObject({ text: 'What is entropy?', mentions: [], quotes: [], attachments: [] });
    expect(input).toHaveTextContent('');
  });

  it('an interrupted answer says why and when, and Resume starts it again', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    await within(side()).findByRole('region', { name: 'Pinned' });
    await user.click(screen.getByTestId('message-input'));
    await user.keyboard('hit the limit{Enter}');
    const alert = await screen.findByText('Answer interrupted: subscription limit');
    const card = alert.closest<HTMLElement>('.kb-interrupt');
    if (!card) { throw new Error('Missing interrupt card'); }
    expect(card).toHaveTextContent('ChatGPT subscription limit reached.');
    expect(card).toHaveTextContent(/The limit resets/);
    await user.click(within(card).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(fake.calls.some((c) => /\/resume$/.test(c.path))).toBe(true));
    // 2026-10-21: the new answer takes the interrupted one's place — no second card piles up.
    await waitFor(() => expect(screen.queryByText('Answer interrupted: subscription limit')).not.toBeInTheDocument());
    expect(screen.getAllByRole('article', { name: 'Answer' })).toHaveLength(1);
  });

  it('[feature:chat.delete] ⋯ menu: export goes through the native save dialog; save to wiki opens the analysis page; delete asks first', async () => {
    const user = userEvent.setup();
    const { fake, services } = renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    const more = await within(centre).findByRole('button', { name: /More for/ });
    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: 'Export' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Export chat' })).getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(fake.bridge.saveTextFile).toHaveBeenCalledWith(expect.objectContaining({ suggested_name: 'Why is there a logarithm in the loss.md' })));
    expect(await within(centre).findByRole('status')).toHaveTextContent('Exported to /Users/me/Downloads/');

    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: 'Save to wiki as analysis' }));
    await waitFor(() => expect(openTarget(services.ui.getState())).toMatchObject({ type: 'page', id: 'p-c1' }));

    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    const title = 'Delete «Why is there a logarithm in the loss?» permanently?';
    const preview = await screen.findByRole('dialog', { name: title });
    expect(preview).toHaveTextContent('Materials, wiki pages and decks created from it stay in your library.');
    await user.click(within(preview).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: title })).not.toBeInTheDocument());
    expect(fake.calls.some((call) => call.path === '/kb/chats/c1' && call.method === 'DELETE')).toBe(false);
    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    const confirm = await screen.findByRole('dialog', { name: title });
    const keep = within(confirm).getByRole('checkbox', { name: /learning counts in Me/ });
    expect(keep).toBeChecked();
    await user.click(keep);
    await user.click(within(confirm).getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({
      method: 'DELETE', path: '/kb/chats/c1', query: expect.objectContaining({ keep_experience: false }),
    })));
    await waitFor(() => expect(within(side()).queryByRole('button', { name: /Why is there a logarithm/ })).not.toBeInTheDocument());
  });

  it('shows shaping and its cancel action, then opens the page and names the wiki model on retry', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    const warning = 'Chat model reached its limit. Shaped with Wiki LLM: Claude Code (wiki-model).';
    world.saveWarnings = { 'c1-a1': warning };
    const { services } = renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    const answer = await within(centre).findByRole('article', { name: 'Answer' });
    let cancel: (() => void) | undefined;
    const original = services.chats.getState().saveMessage;
    services.chats.setState({
      saveMessage: () => new Promise((resolve) => {
        cancel = () => resolve({ ok: false, error: 'Wiki shaping was cancelled.' });
      }),
      stop: async () => { cancel?.(); return { ok: true, value: undefined }; },
    });
    await user.click(within(answer).getByRole('button', { name: 'Save to wiki' }));
    expect(within(answer).getByRole('button', { name: 'Shaping for wiki…' })).toHaveAttribute('aria-busy', 'true');
    await user.click(within(answer).getByRole('button', { name: 'Cancel wiki shaping' }));
    expect(await within(centre).findByRole('status')).toHaveTextContent('Wiki shaping was cancelled.');
    expect(openTarget(services.ui.getState())).toBeNull();
    services.chats.setState({ saveMessage: original });
    await user.click(within(answer).getByRole('button', { name: 'Save to wiki' }));
    await waitFor(() => expect(within(centre).getByRole('status')).toHaveTextContent(warning));
    expect(openTarget(services.ui.getState())?.type).toBe('page');
  });

  it('saving in a previous chat leaves the selected chat and reader in place', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    const answer = await within(centre).findByRole('article', { name: 'Answer' });
    const save = services.chats.getState().saveMessage;
    let release: (() => void) | undefined;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let finish: (() => void) | undefined;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    services.chats.setState({ saveMessage: async (...args) => {
      await wait;
      const result = await save(...args);
      finish?.();
      return result;
    } });
    await user.click(within(answer).getByRole('button', { name: 'Save to wiki' }));
    await user.click(within(side()).getByRole('button', { name: /Seminar questions/ }));
    await act(async () => { release?.(); await finished; });
    expect(services.chats.getState().currentId).toBe('c7');
    expect(openTarget(services.ui.getState())).toBeNull();
  });

  it('a taken analysis name: the reason is shown and nothing opens (no date appended by the backend)', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    const taken = 'A wiki page named “Why is there a logarithm in the loss” already exists. Rename the chat or that page, then save again.';
    world.failures['POST /kb/chats/c1/messages/c1-a1/save'] = { status: 409, detail: taken };
    world.failures['POST /kb/chats/c1/save'] = { status: 409, detail: taken };
    const { services } = renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    const answer = await within(centre).findByRole('article', { name: 'Answer' });
    await user.click(within(answer).getByRole('button', { name: 'Save to wiki' }));
    expect(await within(centre).findByRole('status')).toHaveTextContent(taken);
    expect(openTarget(services.ui.getState())).toBeNull();

    await user.click(within(centre).getByRole('button', { name: /More for/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Save to wiki as analysis' }));
    await waitFor(() => expect(within(centre).getByRole('status')).toHaveTextContent(`Couldn’t save to the wiki: ${taken}`));
    expect(openTarget(services.ui.getState())).toBeNull();
  });

  it('Pin and Rename from the ⋯ menu', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Compare regularisation/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    await user.click(await within(centre).findByRole('button', { name: /More for/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Pin' }));
    await waitFor(() => expect(within(within(side()).getByRole('region', { name: 'Pinned' })).getByRole('button', { name: /Compare regularisation/ })).toBeInTheDocument());
    await user.click(within(centre).getByRole('button', { name: /More for/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const field = within(centre).getByRole('textbox', { name: 'Chat name' });
    await user.clear(field);
    await user.type(field, 'L1 vs L2{Enter}');
    expect(await within(centre).findByRole('heading', { name: 'L1 vs L2' })).toBeInTheDocument();
  });

  it('[feature:chat.edit] Regenerate with no agent: the reason stays under that answer with the way to fix it, and goes with the chat (QA D6/D10)', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    const claude = world.agents.agents.find((a) => a.id === 'claude_code')!;
    Object.assign(claude, { state: 'not_installed', installed: false, reason: 'Claude Code isn’t installed.', action: 'install' });
    world.failures['POST /kb/chats/c1/messages/c1-a1/regenerate'] = { status: 409, detail: 'Claude Code is not installed.' };
    const { services } = renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    const answer = await within(centre).findByRole('article', { name: 'Answer' });
    await user.click(within(answer).getByRole('button', { name: 'Retry' }));
    const error = await within(answer).findByRole('alert');
    expect(error).toHaveTextContent('Claude Code is not installed.');
    await new Promise((r) => { window.setTimeout(r, 50); });
    expect(within(answer).getByRole('alert')).toBeInTheDocument(); // not a notice that hides itself
    await user.click(within(error).getByRole('button', { name: 'Install in Settings…' }));
    expect(services.ui.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'conn' });
    act(() => { services.ui.getState().closeSettings(); services.chats.getState().open('c2'); });
    await waitFor(() => expect(within(centre).queryByText('Claude Code is not installed.')).not.toBeInTheDocument());
  });

  it('a material deleted while its chat is open: the citation turns "no longer available" at once (QA D4/B9)', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const answer = await within(screen.getByRole('region', { name: 'Chat' })).findByRole('article', { name: 'Answer' });
    expect(within(answer).getAllByRole('button', { name: 'Source 1: Lecture 5' }).length).toBeGreaterThan(0);
    await act(async () => { await services.library.getState().forgetMaterial('m5'); });
    await user.click(within(answer).getByRole('button', { name: /^Sources · / }));
    const sources = within(answer).getByRole('group', { name: 'Sources' });
    expect(within(sources).getByRole('button', { name: 'Source 1: Lecture 5 (no longer available)' })).toBeInTheDocument();
    await user.click(within(sources).getByRole('button', { name: /Source 1/ }));
    expect(await screen.findByText('This source is no longer available.')).toBeInTheDocument();
  });

  it('a chip to a page that is gone says "Page was removed" and opens nothing; opening a removed page offers Close, not Try again (QA D5)', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    const answer = world.chats.find((c) => c.id === 'c1')!.messages[1]!;
    const pagePart = answer.parts.find((p) => p.type === 'page')!;
    Object.assign(pagePart, { available: false });
    world.failures['GET /kb/wiki/pages/p-entropy'] = { status: 404, detail: 'Page not found.' };
    const { services } = renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /Why is there a logarithm/ }));
    const article = await within(screen.getByRole('region', { name: 'Chat' })).findByRole('article', { name: 'Answer' });
    const gone = within(article).getAllByRole('note', { name: 'Entropy: page was removed' })[0]!;
    expect(gone).toHaveTextContent('Page was removed');
    expect(within(article).queryByRole('button', { name: 'Wiki page: Entropy' })).not.toBeInTheDocument();

    // A page deleted after the chat was read: the panel says so and the chats mark it.
    act(() => { services.ui.getState().openDocument({ type: 'page', id: 'p-entropy' }); });
    const panel = await screen.findByRole('complementary', { name: 'Document' });
    expect(await within(panel).findByText('Page was removed from the wiki.')).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('a saved empty recording chat has no explanatory block or recording badge', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    const c2 = world.chats.find((c) => c.id === 'c2')!;
    Object.assign(c2, { messages: [], state: 'idle' });
    renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /What did I miss in lecture 8/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    await within(centre).findByRole('heading', { name: /What did I miss in lecture 8/ });
    expect(within(centre).queryByText('Ask about the lecture', { exact: true })).toBeNull();
    expect(within(centre).queryByText('during recording', { exact: true })).toBeNull();
  });

  it('Rename: leaving the field saves the change; an unchanged or empty name just closes it (QA D7)', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: /Compare regularisation/ }));
    const centre = screen.getByRole('region', { name: 'Chat' });
    await user.click(await within(centre).findByRole('button', { name: /More for/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const field = within(centre).getByRole('textbox', { name: 'Chat name' });
    await user.clear(field);
    await user.type(field, 'Blurred name');
    await user.click(within(centre).getByRole('log', { name: 'Conversation' }));
    expect(await within(centre).findByRole('heading', { name: 'Blurred name' })).toBeInTheDocument();
    expect(fake.calls.filter((c) => c.method === 'PATCH' && /\/kb\/chats\/[^/]+$/.test(c.path))).toHaveLength(1);
    await user.click(within(centre).getByRole('button', { name: /More for/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    await user.clear(within(centre).getByRole('textbox', { name: 'Chat name' }));
    await user.click(within(centre).getByRole('log', { name: 'Conversation' }));
    expect(within(centre).queryByRole('textbox', { name: 'Chat name' })).not.toBeInTheDocument();
    expect(within(centre).getByRole('heading', { name: 'Blurred name' })).toBeInTheDocument();
  });

  it('"All chats" takes the whole centre: search, filters, folder; a row opens the chat', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: 'All chats · 7' }));
    const all = screen.getByRole('region', { name: 'All chats' });
    expect(await within(all).findByRole('button', { name: /^Transformer paper review/ })).toBeInTheDocument();
    // The Folder label and its select are one unit, so a narrow toolbar wraps them together (QA D16).
    expect(within(within(all).getByTestId('allchats-folder')).getByRole('combobox', { name: 'Folder' })).toBeInTheDocument();
    await user.click(within(all).getByRole('radio', { name: 'Pinned' }));
    await waitFor(() => expect(within(all).queryByRole('button', { name: /^Transformer paper review/ })).not.toBeInTheDocument());
    expect(within(all).getByRole('button', { name: /^Exam preparation for ML/ })).toBeInTheDocument();
    await user.click(within(all).getByRole('radio', { name: 'All' }));
    await user.type(within(all).getByRole('searchbox', { name: 'Find in chats' }), 'regular');
    await waitFor(() => expect(within(all).getAllByRole('button', { name: /^Compare regularisation/ })).toHaveLength(1));
    await user.click(within(all).getByRole('button', { name: /^Compare regularisation/ }));
    expect(await screen.findByRole('heading', { name: 'Compare regularisation approaches' })).toBeInTheDocument();
  });
});

const c = (seg: number) => ({ material_id: 's1', seg, available: true, material_title: 'Seminar', start_ms: null, end_ms: null, page: 1, quote: 'q' });

describe('Answer text', () => {
  it('safe Markdown: raw HTML is text, script links and images are not live; chips stay inline', () => {
    render(
      <InlineMarkdown
        pieces={['See <img src=x onerror="alert(1)"> and [bad](javascript:alert(1)) and [ok](https://example.org) ', 0, ' **done** ![pic](https://t.example/x.png)']}
        slot={(i, key) => <button key={key} type="button">chip {i}</button>}
      />,
    );
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText(/<img src=x/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'bad' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'ok' })).toHaveAttribute('href', 'https://example.org/');
    expect(screen.getByRole('button', { name: 'chip 0' }).closest('p')).toHaveTextContent('chip 0 done');
  });

  it('an ordered list keeps its first number (a list saved as separate blocks no longer restarts at 1)', () => {
    const { container } = render(<InlineMarkdown pieces={['2. two\n3. three']} slot={() => null} />);
    expect(container.querySelector('ol')).toHaveAttribute('start', '2');
    const { container: wiki } = render(<AnswerMarkdown content={'3. three'} citations={[]} activeSessionId={null} onCite={() => undefined} />);
    expect(wiki.querySelector('ol')).toHaveAttribute('start', '3');
    const { container: first } = render(<InlineMarkdown pieces={['1. one']} slot={() => null} />);
    expect(first.querySelector('ol')).not.toHaveAttribute('start');
  });

  it('forgetInChat: a gone page/material is marked in every part; nothing else changes identity', () => {
    const chat = chatWorld().chats.find((c) => c.id === 'c1')!;
    expect(forgetInChat(chat, { material: 'm-unrelated' })).toBe(chat);
    const after = forgetInChat(forgetInChat(chat, { page: 'p-entropy' }), { material: 'm1' });
    const parts = after.messages[1]!.parts;
    expect(parts.filter((p) => p.type === 'page').every((p) => p.type === 'page' && p.available === false)).toBe(true);
    const conn = parts.find((p) => p.type === 'connection');
    if (conn?.type !== 'connection') { throw new Error('connection expected'); }
    expect(conn.folders.find((f) => f.citation.material_id === 'm1')!.citation.available).toBe(false);
    expect(conn.folders.filter((f) => f.citation.material_id !== 'm1').every((f) => f.citation.available)).toBe(true);
    expect(after.messages[0]).toBe(chat.messages[0]);
  });

  it('parts: text/cite/page flow as one run; a connection is its own block; tools are not text', () => {
    const state = chatWorld();
    const parts = state.chats.find((c) => c.id === 'c1')!.messages[1]!.parts;
    const blocks = toBlocks(parts);
    expect(blocks.map((b) => b.kind)).toEqual(['inline', 'connection']);
    // Copy keeps the Markdown the agent wrote; chips become their names.
    expect(plainText(parts)).toMatch(/^Cross-entropy is \*\*Shannon entropy\*\* applied to the model’s error Entropy\./);
    expect(plainText(parts)).not.toMatch(/Read page/);
  });

  it('parts: citations side by side are one claim — one slot, the space before them dropped', () => {
    const blocks = toBlocks([
      { type: 'text', text: 'One clear recommendation. ' },
      { type: 'cite', citation: c(1) }, { type: 'text', text: ' ' }, { type: 'cite', citation: c(1) },
      { type: 'cite', citation: c(2) },
      { type: 'text', text: ' Next claim' }, { type: 'cite', citation: c(2) },
    ]);
    expect(blocks).toHaveLength(1);
    const run = blocks[0]!;
    if (run.kind !== 'inline') { throw new Error('inline run expected'); }
    expect(run.pieces).toEqual(['One clear recommendation.', 0, ' Next claim', 1]);
    expect(run.slots.map((s) => (s.type === 'cites' ? s.citations.map((x) => x.seg) : s.type))).toEqual([[1, 1, 2], [2]]);
  });
});

describe('Selecting several chats in "All chats" (0.3.1 F4)', () => {
  it('ticks rows without opening them; Pin pins both; a new search starts the selection over', async () => {
    const user = userEvent.setup();
    const { fake, services } = renderKb({ world: chatWorld() });
    await user.click(await within(side()).findByRole('button', { name: 'All chats · 7' }));
    const all = screen.getByRole('region', { name: 'All chats' });
    const rowOf = (name: string) => {
      const row = within(all).getByRole('button', { name: new RegExp(`^${name}`) }).closest<HTMLElement>('[role="row"]');
      if (!row) { throw new Error(`Missing row for ${name}`); }
      return row;
    };
    await waitFor(() => expect(rowOf('Transformer paper review')).toBeTruthy());
    const before = services.chats.getState().currentId;
    await user.click(rowOf('Transformer paper review').querySelector('[data-sel-box]')!);
    await user.keyboard('{Meta>}');
    await user.click(within(rowOf('Compare regularisation')).getByRole('button', { name: /^Compare regularisation/ }));
    await user.keyboard('{/Meta}');
    expect(services.chats.getState().currentId).toBe(before);
    const bar = within(all).getByRole('toolbar', { name: '2 selected' });
    await user.click(within(bar).getByRole('button', { name: 'Actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Pin' }));
    await waitFor(() => expect(fake.world.chats.filter((c) => c.pinned).map((c) => c.id)).toEqual(expect.arrayContaining(['c3', 'c6'])));
    await user.click(rowOf('Transformer paper review').querySelector('[data-sel-box]')!);
    expect(within(all).getByRole('toolbar', { name: '1 selected' })).toBeInTheDocument();
    await user.type(within(all).getByRole('searchbox', { name: 'Find in chats' }), 'x');
    await waitFor(() => expect(within(all).queryByRole('toolbar', { name: /selected/ })).not.toBeInTheDocument());
  });
});

async function chats() {
  const user = userEvent.setup();
  const r = renderKb({ world: chatWorld() });
  const panel = side();
  await within(panel).findByRole('region', { name: 'Pinned' });
  const rowOf = (name: string) => {
    const row = within(panel).getByRole('button', { name: new RegExp(`^${name}`) }).closest<HTMLElement>('[role="row"]');
    if (!row) { throw new Error(`Missing row for ${name}`); }
    return row;
  };
  const tick = async (...names: Array<string>) => { for (const n of names) { await user.click(rowOf(n).querySelector('[data-sel-box]')!); } };
  return { ...r, user, panel, rowOf, tick };
}

describe('Selecting several chats in the side panel (0.3.1 F4)', () => {

  it('selecting doesn’t open a chat; Actions can pin with Undo, mark as read and save to the wiki', async () => {
    const { user, panel, rowOf, tick, fake, services } = await chats();
    const before = services.chats.getState().currentId;
    await tick('Transformer paper review', 'Compare regularisation');
    expect(rowOf('Transformer paper review')).toHaveAttribute('aria-selected', 'true');
    expect(services.chats.getState().currentId).toBe(before);
    const bar = within(panel).getByRole('toolbar', { name: '2 selected' });
    expect(within(bar).getAllByRole('button').map((b) => b.textContent)).toEqual(['Select all', 'Actions', 'Done']);
    await user.click(within(bar).getByRole('button', { name: 'Actions' }));
    await user.click(await screen.findByRole('menuitem', { name: /Mark as read/ }));
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/kb/chats/c3/read')).toBe(true));
    await tick('Transformer paper review', 'Compare regularisation');
    await user.click(within(within(panel).getByRole('toolbar', { name: '2 selected' })).getByRole('button', { name: 'Actions' }));
    // Decision 9: a chat saved without its uncited diagrams is counted in the toast.
    fake.world.saveWarnings = { c3: 'Saved without 1 diagram: it has no quotes from your materials.' };
    await user.click(await screen.findByRole('menuitem', { name: /Save to wiki as analyses/ }));
    expect(await screen.findByTestId('toast')).toHaveTextContent(
      'Saved 2 chats to the wiki as analyses. 1 saved without diagrams: they have no quotes from your materials.');
    await tick('Transformer paper review', 'Compare regularisation');
    await user.click(within(within(panel).getByRole('toolbar', { name: '2 selected' })).getByRole('button', { name: 'Actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Pin' }));
    expect(await screen.findByTestId('toast')).toHaveTextContent('Pinned 2 chats');
    expect(fake.world.chats.filter((c) => c.pinned).map((c) => c.id).sort()).toEqual(['c3', 'c4', 'c5', 'c6']);
    await user.click(within(screen.getByTestId('toast')).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(fake.world.chats.filter((c) => c.pinned).map((c) => c.id).sort()).toEqual(['c4', 'c5']));
  });

  it('Delete asks once; wiki pages stay; a chat still answering is skipped and the toast says so', async () => {
    const { user, rowOf, tick, fake } = await chats();
    await tick('Why is there a logarithm', 'What did I miss in lecture 8');
    within(rowOf('Why is there a logarithm')).getByRole('button').focus();
    await user.keyboard('{Meta>}{Backspace}{/Meta}');
    const dialog = await screen.findByRole('dialog', { name: 'Delete 2 chats?' });
    expect(within(dialog).getByRole('checkbox', { name: /learning counts in Me/ })).toBeChecked();
    expect(dialog).toHaveTextContent('Wiki pages saved from them stay');
    expect(dialog).toHaveTextContent('still answering');
    await user.click(await within(dialog).findByRole('button', { name: 'Delete 2' }));
    expect(await screen.findByTestId('toast')).toHaveTextContent('Deleted 1, skipped 1 — “What did I miss in lecture 8” is still answering');
    expect(fake.world.chats.some((c) => c.id === 'c1')).toBe(false);
    expect(fake.world.chats.some((c) => c.id === 'c2')).toBe(true);
  });

  it('⌘⇧E exports the chosen chats; a folder that isn’t empty asks first', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.exportFolders = { '/Users/me/Documents/Busy': 2 };
    const { fake } = renderKb({ world, bridge: { chooseExportFolder: vi.fn(async () => '/Users/me/Documents/Busy') } });
    const panel = side();
    await within(panel).findByRole('region', { name: 'Pinned' });
    const rowOf = (name: string) => {
      const row = within(panel).getByRole('button', { name: new RegExp(`^${name}`) }).closest<HTMLElement>('[role="row"]');
      if (!row) { throw new Error(`Missing row for ${name}`); }
      return row;
    };
    await user.click(rowOf('Transformer paper review').querySelector('[data-sel-box]')!);
    await user.click(rowOf('Seminar questions').querySelector('[data-sel-box]')!);
    within(rowOf('Seminar questions')).getByRole('button').focus();
    await user.keyboard('{Meta>}{Shift>}e{/Shift}{/Meta}');
    const ask = await screen.findByRole('dialog', { name: 'Export into a folder that isn’t empty?' });
    expect(ask).toHaveTextContent('“Busy” already holds 2 items.');
    expect(fake.calls.some((c) => c.path === '/kb/export/items')).toBe(false);
    await user.click(within(ask).getByRole('button', { name: 'Export here' }));
    expect(await screen.findByTestId('toast')).toHaveTextContent('Exported 2 files to «Busy»');
    expect(fake.calls.find((c) => c.path === '/kb/export/items')?.body).toEqual({
      path: '/Users/me/Documents/Busy', overwrite: true, items: [{ type: 'chat', id: 'c6' }, { type: 'chat', id: 'c7' }],
    });
  });
});

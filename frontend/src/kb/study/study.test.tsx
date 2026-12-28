import { describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { KbStudyPart } from './api';
import { serveFake } from '../test/fakeKb';
import type { FakeWorld } from '../test/fakeKb';
import { studyCard, studyWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';
import type { BridgeRequest, HttpMethod } from '../../api/bridge';
import { createFakeBridge } from '../test/fakeBridge';

const call = (w: FakeWorld, method: HttpMethod, path: string, body?: unknown) => serveFake(w, { method, path, body });
function block(w: FakeWorld, id: string): KbStudyPart {
  const part = w.chats.flatMap((c) => c.messages.flatMap((m) => m.parts)).find((p) => p.type === 'study' && p.id === id);
  if (part?.type !== 'study') { throw new Error('Missing study block'); }
  return part;
}

function studyRoute(host: HTMLElement) {
  const route = host.querySelector<HTMLElement>('.kb-st-route');
  if (!route) { throw new Error('Missing study route'); }
  return route;
}

describe('Fake backend: the /kb/study routes of the phase-S contract', () => {
  it('grades move to the next card, marks change groups, and every change is a part_update of the message', () => {
    const w = studyWorld();
    expect(call(w, 'POST', '/kb/study/st-deck/grade', { item_id: 'c-1', grade: 'easy' }))
      .toMatchObject({ ok: true, data: { position: 1, side: 'question', groups: { new: 2, known: 1 } } });
    expect(call(w, 'POST', '/kb/study/st-deck/grade', { item_id: 'nope', grade: 'good' })).toMatchObject({ ok: false, status: 404 });
    call(w, 'POST', '/kb/study/st-deck/mark', { item_ids: ['c-2'], mark: 'hard' });
    expect(block(w, 'st-deck').groups.hard).toBe(1);
    expect(w.chatEvents.c12!.filter((e) => (e.type as string) === 'part_update')).toHaveLength(2);
  });

  it('one block away from the chat at a time (A-4); saving adds the page; a deck page studies beside the chat only (bug 1)', () => {
    const w = studyWorld();
    call(w, 'PATCH', '/kb/study/st-deck', { place: 'panel' });
    call(w, 'PATCH', '/kb/study/st-test', { place: 'window' });
    expect([block(w, 'st-deck').place, block(w, 'st-test').place]).toEqual(['chat', 'window']);
    expect(call(w, 'POST', '/kb/study/st-deck/save', { decision: 'allow' })).toMatchObject({ ok: true, data: { save: { status: 'saved' } } });
    expect(call(w, 'POST', '/kb/study/st-deck/save', { decision: 'allow' })).toMatchObject({ ok: false, status: 409 });
    const studied = call(w, 'POST', '/kb/study/decks/p-deck/study', { mode: 'hard' });
    expect(studied).toMatchObject({ data: {
      study: { place: 'panel', origin: 'show', mode: 'hard', total: 1 }, chat_id: 'chat-wiki-study',
    } });
    const listed = call(w, 'GET', '/kb/chats');
    if (!listed?.ok || !Array.isArray(listed.data)) { throw new Error('Missing chat list'); }
    const ids = listed.data.map((chat: unknown) => {
      if (typeof chat !== 'object' || chat === null || !('id' in chat) || typeof chat.id !== 'string') {
        throw new Error('Missing chat list ID');
      }
      return chat.id;
    });
    expect(ids).not.toContain('chat-wiki-study');
    expect(block(w, 'st-test').place).toBe('chat');
  });
});

// ---- the block in the chat ------------------------------------------------------------------------

const side = () => screen.getByRole('region', { name: 'Chats' });
async function openChat(name: RegExp, options: Parameters<typeof renderKb>[0] = {}) {
  const user = userEvent.setup();
  const view = renderKb({ world: studyWorld(), ...options });
  await user.click(await within(side()).findByRole('button', { name }));
  return { user, ...view };
}
const requests = (fake: { calls: Array<{ method: string; path: string; body?: unknown }> }, prefix = '/kb/study/') =>
  fake.calls.filter((c) => c.path.startsWith(prefix)).map((c) => `${c.method} ${c.path}`);

describe('Flashcards in the chat (variant C)', () => {
  it('P3-d: the top card of the pile flips to the answer with the agent explanation apart; I know this = Good and the card leaves the pile', async () => {
    const { user, fake } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(within(deck).getByText('3 left')).toBeInTheDocument();
    expect(within(deck).getByRole('region', { name: 'Question' })).toHaveTextContent('How did Boltzmann write entropy?');
    expect(within(deck).queryByRole('region', { name: 'Answer' })).toBeNull();
    // Before the flip, grades exist only as hidden drag stamps.
    expect(within(deck).queryByRole('group', { name: 'How well did you remember?' })).toBeNull();
    expect(within(deck).queryByRole('button', { name: /^(Again|Hard|Good|Easy)\b/ })).toBeNull();
    expect(within(deck).queryByText(/Not yet|next in/)).toBeNull();
    for (const text of ['Again', 'Good', 'Easy']) {
      expect(within(deck).getByText(text)).toHaveAttribute('aria-hidden', 'true');
    }
    expect(within(deck).getByRole('button', { name: 'Skip — back to the pile (→)' })).toBeInTheDocument();
    expect(within(deck).getByRole('button', { name: 'Bring back the last card (←)' })).toBeDisabled();

    await user.click(within(deck).getByText('How did Boltzmann write entropy?'));
    const answer = await within(deck).findByRole('region', { name: 'Answer' });
    expect(answer).toHaveTextContent('S = k·ln W');
    expect(within(answer).getByText(/Like counting the ways/)).toBeInTheDocument();

    await user.click(within(deck).getByRole('button', { name: /I know this/ }));
    await waitFor(() => expect(within(deck).getByText('2 left')).toBeInTheDocument());
    expect(within(deck).getByRole('region', { name: 'Question' })).toHaveTextContent('Why a logarithm?');
    expect(requests(fake)).toEqual(['PATCH /kb/study/st-deck', 'POST /kb/study/st-deck/pass']);
    expect(fake.calls.find((c) => c.path.endsWith('/pass'))?.body).toEqual({ action: 'know', item_id: 'c-1' });
    expect(fake.calls.filter((c) => c.path.endsWith('/grade') || c.path.endsWith('/mark'))).toEqual([]); // not «hide» any more
  });

  it('P3-d keys on the focused block: Space flips, → skips (under the pile, comes back), ← brings it back, K knows; the pass ends with All done', async () => {
    const { user, fake } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    const top = () => within(deck).getByRole('region', { name: 'Question' });
    deck.focus();
    await user.keyboard(' ');
    await within(deck).findByRole('region', { name: 'Answer' });
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(top()).toHaveTextContent('Why a logarithm?'));
    expect(within(deck).getByText('3 left')).toBeInTheDocument(); // skipped, still on the pile
    expect(fake.calls.filter((c) => c.path.endsWith('/pass')).map((c) => c.body)).toEqual([{ action: 'skip', item_id: 'c-1' }]);
    deck.focus();
    await user.keyboard('{ArrowLeft}');
    await waitFor(() => expect(top()).toHaveTextContent('How did Boltzmann write entropy?'));
    for (const key of ['k', '{Enter}', 'K']) {
      deck.focus();
      await user.keyboard(key);
      await waitFor(() => expect(within(deck).queryAllByRole('button', { name: /I know this/ }).every((b) => !b.hasAttribute('disabled'))).toBe(true));
    }
    const done = await within(deck).findByRole('status');
    expect(done).toHaveTextContent('All done');
    // Q1 p3 L5: the pass ends only when every card is known, so «N come back» counts the cards that got
    // Again on a skip in this pass (the schedule brings them back sooner), never an always-zero rest.
    expect(done).toHaveTextContent('3 known · 1 comes back sooner by the schedule');
    expect(within(deck).getByText('done')).toBeInTheDocument();
    await user.click(within(done).getByRole('button', { name: 'Go through again' }));
    await waitFor(() => expect(within(deck).getByText('3 left')).toBeInTheDocument());
    expect(fake.calls.filter((c) => c.path.endsWith('/pass')).map(({ body }) => {
      if (typeof body !== 'object' || body === null || !('action' in body)) { throw new Error('Missing pass action'); }
      return body.action;
    }))
      .toEqual(['skip', 'back', 'know', 'know', 'know', 'restart']);
  });

  it('Save to Study: Deny keeps it in the chat and says so; Save to Study still works later and links the page', async () => {
    const { user } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(within(deck).getByText('Codex wants to create')).toBeInTheDocument();
    expect(within(deck).getByText('Study/Decks/Lecture 8.md')).toBeInTheDocument();
    await user.click(within(deck).getByRole('button', { name: 'Deny' }));
    expect(await within(deck).findByText(/lives only in this chat; grades are not scheduled/)).toBeInTheDocument();
    await user.click(within(deck).getByRole('button', { name: 'Save to Study' }));
    expect(await within(deck).findByText('Saved to Study')).toBeInTheDocument();
    expect(within(deck).getByRole('button', { name: 'Open' })).toBeInTheDocument();
  });

  it('Rename (U3): a new title without a new agent run; the page path drops characters a file can\'t hold', async () => {
    const { user, fake } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(within(deck).queryByRole('button', { name: 'Rename' })).toBeNull(); // no pencil: the title itself renames
    await user.click(within(deck).getByRole('button', { name: 'Rename: Lecture 8' }));
    const field = within(deck).getByRole('textbox', { name: 'Deck name' });
    await user.clear(field);
    await user.type(field, 'Lecture 8: entropy{Enter}');
    const renamed = await screen.findByRole('region', { name: 'Flashcards: Lecture 8: entropy' });
    expect(within(renamed).getByText('Study/Decks/Lecture 8 entropy.md')).toBeInTheDocument();
    expect(fake.calls.filter((c) => c.path === '/kb/study/st-deck/rename')).toHaveLength(1);
    expect(fake.calls.some((c) => c.path.endsWith('/messages'))).toBe(false);
    await user.click(within(renamed).getByRole('button', { name: 'Rename: Lecture 8: entropy' }));
    await user.keyboard('{Escape}');
    expect(within(renamed).queryByRole('textbox', { name: 'Deck name' })).toBeNull();
    expect(within(renamed).getByRole('button', { name: 'Rename: Lecture 8: entropy' })).toHaveFocus();
  });

  it('the title opens rename from the keyboard (Enter, F2); Esc cancels; Space on the title or in the field never flips the card', async () => {
    const { user, fake } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    const title = within(deck).getByRole('button', { name: 'Rename: Lecture 8' });
    expect(title).toHaveClass('kb-st-title__btn');
    expect(title).toHaveTextContent(/^Lecture 8$/); // only the name, not «Flashcards ·»
    expect(within(deck).getByText('Flashcards ·')).toBeInTheDocument();
    const before = fake.calls.length;

    title.focus();
    await user.keyboard('{Enter}');
    const field = within(deck).getByRole('textbox', { name: 'Deck name' });
    expect(field).toHaveFocus();
    await user.keyboard(' x');
    expect(field).toHaveValue('Lecture 8 x');
    expect(within(deck).queryByRole('region', { name: 'Answer' })).toBeNull(); // not flipped
    await user.keyboard('{Escape}');
    expect(within(deck).queryByRole('textbox', { name: 'Deck name' })).toBeNull();
    const back = within(deck).getByRole('button', { name: 'Rename: Lecture 8' });
    expect(back).toHaveFocus();

    await user.keyboard(' ');
    await within(deck).findByRole('textbox', { name: 'Deck name' }); // Space activates the title: rename, no flip
    expect(within(deck).queryByRole('region', { name: 'Answer' })).toBeNull();
    await user.keyboard('{Escape}');
    within(deck).getByRole('button', { name: 'Rename: Lecture 8' }).focus();
    await user.keyboard('{F2}');
    expect(within(deck).getByRole('textbox', { name: 'Deck name' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(fake.calls.slice(before).filter((c) => c.path.startsWith('/kb/study/'))).toEqual([]); // nothing renamed, nothing flipped
  });

  it('a block the agent didn\'t make (Study from a deck page) has a plain title: no rename', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: studyWorld() });
    await screen.findByRole('region', { name: 'Chats' });
    act(() => services.ui.getState().openDocument({ type: 'page', id: 'p-deck' }));
    await user.click(await screen.findByRole('button', { name: 'Hard first' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    const deck = within(panel).getByRole('region', { name: 'Flashcards: Thermodynamics' });
    expect(within(deck).getByText('Thermodynamics')).toHaveClass('kb-st-title__text');
    expect(within(deck).queryByRole('button', { name: /^Rename/ })).toBeNull();
  });

  it('U2: a deck starts open, folds to its title line without losing its place, and stays folded after a restart', async () => {
    const { user, fake, unmount } = await openChat(/Lecture 8 — cards/);
    let deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    const fold = within(deck).getByRole('button', { name: 'Collapse' });
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    const before = fake.calls.length;
    // The fold chevron comes first, before the icon and the title (chat only).
    expect(deck.querySelector('.kb-st-head')!.firstElementChild).toBe(fold);
    await user.click(fold);
    expect(within(deck).queryByRole('progressbar')).toBeNull();
    expect(within(deck).getByText('Flashcards ·')).toBeInTheDocument();
    expect(within(deck).getByRole('button', { name: 'Rename: Lecture 8' })).toBeInTheDocument();
    expect(within(deck).getByRole('button', { name: 'Expand' })).toHaveAttribute('aria-expanded', 'false');
    expect(fake.calls.slice(before)).toEqual([]); // no agent, no request
    unmount();

    renderKb({ world: studyWorld(), keepStorage: true });
    await userEvent.setup().click(await within(side()).findByRole('button', { name: /Lecture 8 — cards/ }));
    deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(within(deck).queryByRole('progressbar')).toBeNull();
    await user.click(within(deck).getByRole('button', { name: 'Expand' }));
    expect(within(deck).getByText('3 left')).toBeInTheDocument();
  });

  it('U2 (decision 5): a folded deck opened beside the chat is open there; the thread keeps a folded "Open beside the chat" row; back in the chat the fold is kept', async () => {
    const { user, fake } = await openChat(/Lecture 8 — cards/);
    let deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    await user.click(within(deck).getByRole('button', { name: 'Collapse' }));
    const before = fake.calls.length;
    await user.click(within(deck).getByRole('button', { name: 'Bigger — beside the chat' }));

    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    const beside = within(panel).getByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(within(beside).getByRole('progressbar', { name: 'Progress' })).toBeInTheDocument();
    expect(within(beside).getByText('3 left')).toBeInTheDocument();
    expect(within(beside).queryByRole('button', { name: /^(Collapse|Expand)$/ })).toBeNull();
    await waitFor(() => expect(beside).toHaveFocus()); // keyboard focus follows the block

    const row = screen.getByRole('group', { name: 'Flashcards: Lecture 8' });
    expect(within(row).getByText('Flashcards · Lecture 8')).toBeInTheDocument();
    expect(within(row).getByText('Open beside the chat')).toBeInTheDocument();
    expect(row.querySelector('.kb-st-ph__where [data-icon="panelRight"]')).not.toBeNull();
    expect(within(row).queryByRole('progressbar')).toBeNull();
    expect(fake.calls.slice(before).map((c) => `${c.method} ${c.path}`).filter((c) => c.startsWith('POST') || c.includes('/kb/study/')))
      .toEqual(['PATCH /kb/study/st-deck']); // folding and moving call no agent

    await user.click(within(row).getByRole('button', { name: 'Bring back' }));
    deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(within(deck).getByRole('button', { name: 'Expand' })).toHaveAttribute('aria-expanded', 'false');
    expect(within(deck).queryByRole('progressbar')).toBeNull();
    await waitFor(() => expect(deck).toHaveFocus());
  });

  it('moves beside the chat and back: one block in one place, the thread keeps a placeholder, the agent is told what is open', async () => {
    const { user, fake } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(screen.queryByRole('note', { name: /Agent sees/ })).toBeNull();
    await user.click(within(deck).getByRole('button', { name: 'Bigger — beside the chat' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    expect(within(panel).getByRole('region', { name: 'Flashcards: Lecture 8' })).toBeInTheDocument();
    expect(screen.getAllByRole('region', { name: 'Flashcards: Lecture 8' })).toHaveLength(1);
    const placeholder = screen.getByRole('group', { name: 'Flashcards: Lecture 8' });
    expect(within(placeholder).getByText('Open beside the chat')).toBeInTheDocument();
    expect(screen.getByRole('note', { name: 'Agent sees: Flashcards, card 1 of 3 · question side, beside the chat' })).toBeInTheDocument();

    await user.click(screen.getByRole('textbox', { name: 'Message' }));
    await user.keyboard('explain this card{Enter}');
    await waitFor(() => expect(fake.calls.some((c) => c.path === '/kb/chats/c12/messages')).toBe(true));
    const sent = fake.calls.find((c) => c.path === '/kb/chats/c12/messages')?.body;
    expect(sent).toMatchObject({ context: { open_study_id: 'st-deck' } });

    await user.click(within(placeholder).getByRole('button', { name: 'Bring back' }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Flashcards and tests' })).toBeNull());
    expect(await screen.findByRole('region', { name: 'Flashcards: Lecture 8' })).toBeInTheDocument();
    expect(fake.world.chats.find((c) => c.id === 'c12')!.messages[1]!.parts.find((p) => p.type === 'study')).toMatchObject({ place: 'chat' });
  });

  it('one size button, two states: ⤢ in the chat, ⤡ beside it; beside it × too, and no header of its own', async () => {
    const { user, fake } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    const route = studyRoute(deck);
    expect(within(route).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Bigger — beside the chat']);
    expect(route.querySelector('[data-icon="grow"]')).not.toBeNull();
    await user.click(within(deck).getByRole('button', { name: 'Bigger — beside the chat' }));

    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    const beside = within(panel).getByRole('region', { name: 'Flashcards: Lecture 8' });
    const sized = studyRoute(beside);
    // Bug 1 (2026-10-26): × is always there beside the chat; ⤡ because this chat is open in the centre.
    expect(within(sized).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Smaller — back into the chat', 'Close']);
    expect(sized.querySelector('[data-icon="shrink"]')).not.toBeNull();
    expect(within(beside).getByText('Flashcards ·')).toBeInTheDocument(); // the full «Kind · Title» beside the chat too
    expect(within(beside).getByRole('button', { name: 'Rename: Lecture 8' })).toBeInTheDocument();
    expect(panel.querySelector('.kb-head')).toBeNull();
    expect(within(panel).queryByRole('button', { name: 'Bigger — beside the chat' })).toBeNull();

    await user.click(within(beside).getByRole('button', { name: 'Smaller — back into the chat' }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Flashcards and tests' })).toBeNull());
    const back = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(within(back).getByRole('button', { name: 'Bigger — beside the chat' })).toBeInTheDocument();
    await waitFor(() => expect(back).toHaveFocus());
    await waitFor(() => expect(block(fake.world, 'st-deck').place).toBe('chat'));
  });

  it('× beside the chat hides the panel; the block of the open chat goes back into it (bug 1)', async () => {
    const { user, fake } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    await user.click(within(deck).getByRole('button', { name: 'Bigger — beside the chat' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Flashcards and tests' })).toBeNull());
    const centre = screen.getByRole('region', { name: 'Chat' });
    expect(await within(centre).findByRole('region', { name: 'Flashcards: Lecture 8' })).toBeInTheDocument();
    await waitFor(() => expect(block(fake.world, 'st-deck').place).toBe('chat'));
  });

  it('a block of a chat that is not in the centre: × only, it goes back into its own chat quietly (bug 1)', async () => {
    const { user, fake, services } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    await user.click(within(deck).getByRole('button', { name: 'Bigger — beside the chat' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    act(() => services.ui.getState().showCenter('materials'));
    const route = studyRoute(within(panel).getByRole('region', { name: 'Flashcards: Lecture 8' }));
    await waitFor(() => expect(within(route).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Close']));
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Flashcards and tests' })).toBeNull());
    await waitFor(() => expect(block(fake.world, 'st-deck').place).toBe('chat'));
  });

  it('closing the panel another way (Esc) still brings the block back into the chat', async () => {
    const { user, fake, services } = await openChat(/Lecture 8 — cards/);
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    await user.click(within(deck).getByRole('button', { name: 'Bigger — beside the chat' }));
    await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    await waitFor(() => expect(block(fake.world, 'st-deck').place).toBe('panel'));
    act(() => services.ui.getState().closeDoc());
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Flashcards and tests' })).toBeNull());
    await waitFor(() => expect(block(fake.world, 'st-deck').place).toBe('chat'));
  });

  it('no separate window anywhere, even on a host that still offers one', async () => {
    const openStudyWindow = vi.fn(async () => true);
    const legacyHost = {
      chooseStorageRoot: vi.fn(async () => '/Users/me/Notes'),
      openStudyWindow, closeStudyWindow: vi.fn(async () => true), onStudyWindowClosed: () => () => undefined,
    };
    const { user } = await openChat(/Lecture 8 — cards/, {
      // An old preload's members: nothing in the interface reads them any more.
      bridge: { ...legacyHost },
    });
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(within(deck).queryByRole('button', { name: /window/i })).toBeNull();
    await user.click(within(deck).getByRole('button', { name: 'Bigger — beside the chat' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    expect(within(panel).queryByRole('button', { name: /window/i })).toBeNull();
    expect(screen.queryByText(/window/i)).toBeNull();
    expect(openStudyWindow).not.toHaveBeenCalled();
  });

  it('the panel of a block that is gone keeps a way out: Close', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: studyWorld() });
    await screen.findByRole('region', { name: 'Chats' });
    act(() => services.ui.getState().openStudy('c12', 'st-gone'));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    expect(within(panel).getByText('This block isn’t here any more')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Flashcards and tests' })).toBeNull());
  });
});

describe('A block stored in the retired own window (place «window»)', () => {
  it('shows in the chat, not as a placeholder, and the backend is told once that it is in the chat', async () => {
    const world = studyWorld();
    call(world, 'PATCH', '/kb/study/st-deck', { place: 'window' });
    const { fake } = await openChat(/Lecture 8 — cards/, { world });
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    expect(within(deck).getByRole('button', { name: 'Bigger — beside the chat' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Flashcards: Lecture 8' })).toBeNull();
    await waitFor(() => expect(block(fake.world, 'st-deck').place).toBe('chat'));
    const moves = fake.calls.filter((c) => c.method === 'PATCH' && c.path === '/kb/study/st-deck');
    expect(moves.map((c) => c.body)).toEqual([{ place: 'chat' }]);
    await new Promise((r) => { setTimeout(r, 50); });
    expect(fake.calls.filter((c) => c.method === 'PATCH' && c.path === '/kb/study/st-deck')).toHaveLength(1);
    expect(screen.queryByRole('note', { name: /window/ })).toBeNull();
  });

  it('a failed move is ignored: the block stays in the chat, no error, no retry', async () => {
    const world = studyWorld();
    call(world, 'PATCH', '/kb/study/st-deck', { place: 'window' });
    const inner = createFakeBridge(world);
    const downstream = inner.requestMock.getMockImplementation();
    if (!downstream) { throw new Error('Missing study route handler'); }
    const request = inner.requestMock.mockImplementation((req: BridgeRequest) => (req.method === 'PATCH' && req.path === '/kb/study/st-deck'
      ? Promise.resolve({ ok: false, status: 503, detail: 'Backend is busy' })
      : downstream(req)));
    await openChat(/Lecture 8 — cards/, { world, bridge: { request: inner.bridge.request } });
    const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
    await waitFor(() => expect(request.mock.calls.filter(([r]) => r.method === 'PATCH' && r.path === '/kb/study/st-deck')).toHaveLength(1));
    await new Promise((r) => { setTimeout(r, 50); });
    expect(screen.getByRole('region', { name: 'Flashcards: Lecture 8' })).toBe(deck);
    expect(within(deck).queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Backend is busy')).toBeNull();
    expect(request.mock.calls.filter(([r]) => r.method === 'PATCH' && r.path === '/kb/study/st-deck')).toHaveLength(1);
  });
});

describe('A test in the chat', () => {
  it('choice and short answers are checked by SKAZ; the open one by the agent, as its opinion; result and retake mistakes', { timeout: 15_000 }, async () => {
    const { user, fake } = await openChat(/Lecture 8 — test/);
    const test = await screen.findByRole('region', { name: 'Test: Lecture 8 check' });
    expect(within(test).getByText('· Choose one')).toBeInTheDocument();
    expect(within(test).queryByText(/made up by/)).toBeNull(); // not before checking

    await user.click(within(test).getByRole('radio', { name: 'S = k·W²' }));
    await user.click(within(test).getByRole('button', { name: 'Check' }));
    expect(await within(test).findByText('Not yet.')).toBeInTheDocument();
    expect(within(test).getByRole('radio', { name: /S = k·ln W.*Correct · from source/ })).toBeInTheDocument();
    expect(within(test).getByRole('radio', { name: /S = k·W².*Your pick · Codex made this one up/ })).toBeInTheDocument();
    expect(within(test).getByRole('radio', { name: /S = W \/ k.*made up by Codex/ })).toBeInTheDocument();

    await user.click(within(test).getByRole('button', { name: 'Next question' }));
    await user.type(await within(test).findByRole('textbox', { name: 'Your answer' }), 'w');
    await user.click(within(test).getByRole('button', { name: 'Check' }));
    expect(await within(test).findByText('Got it.')).toBeInTheDocument();

    await user.click(within(test).getByRole('button', { name: 'Next question' }));
    await user.type(await within(test).findByRole('textbox', { name: 'Your answer' }), 'Because joined systems add up.');
    await user.click(within(test).getByRole('button', { name: 'Ask the agent to check' }));
    // The verdict comes as an update of the block (the chat's event feed), not in the answer to the click.
    // P3-a: the compact result — soft status, SKAZ's count of the key ideas, what is still missing.
    expect(await within(test).findByText('Almost there', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(within(test).getByLabelText('Codex’s opinion · not a fact')).toBeInTheDocument();
    expect(within(test).getByText('· 1½ of 3 key ideas')).toBeInTheDocument();
    expect(within(test).getByText(/Still to add: Joining two systems.*; A logarithm turns/)).toBeInTheDocument();
    expect(within(test).queryByRole('heading', { name: 'How it could look' })).toBeNull(); // the report only on demand
    expect(within(test).getByText(/Think of what happens/)).toBeInTheDocument();
    expect(requests(fake).filter((r) => r.includes('check-open'))).toHaveLength(1);

    await user.click(within(test).getByRole('button', { name: 'See result' }));
    expect(await within(test).findByText('1.5 of 3')).toBeInTheDocument();
    expect(within(test).getByText(/One open answer is almost there, in the agent’s opinion/)).toBeInTheDocument();
    expect(within(test).getByLabelText('almost there')).toBeInTheDocument();
    expect(within(test).getByLabelText('not yet')).toBeInTheDocument();
    await user.click(within(test).getByRole('button', { name: 'Practice the tricky ones · 2' }));
    await waitFor(() => expect(within(test).getByText('1 / 2')).toBeInTheDocument());
    expect(fake.calls.find((c) => c.path.endsWith('/retake'))?.body).toEqual({ mistakes_only: true });
  });

  it('options carry A/B/C keys; with the block focused A/B/C or 1/2/3 pick one (radio semantics kept); typing in a field doesn\'t', async () => {
    const { user, fake } = await openChat(/Lecture 8 — test/);
    const test = await screen.findByRole('region', { name: 'Test: Lecture 8 check' });
    const options = within(test).getAllByRole('radio');
    expect(options.map((o) => o.querySelector('.kb-st-key')?.textContent)).toEqual(['A', 'B', 'C']);
    expect(options.map((o) => o.getAttribute('aria-keyshortcuts'))).toEqual(['A 1', 'B 2', 'C 3']);
    expect(options[0]).toHaveAccessibleName('S = k·W²'); // the badge is not read as part of the option
    expect(test.querySelector('.kb-st-rad, .kb-st-box')).toBeNull();

    test.focus();
    await user.keyboard('b');
    expect(within(test).getByRole('radio', { name: 'S = k·ln W' })).toHaveAttribute('aria-checked', 'true');
    expect(within(test).getByRole('radio', { name: 'S = k·W²' })).toHaveAttribute('aria-checked', 'false');
    await user.keyboard('1');
    expect(within(test).getByRole('radio', { name: 'S = k·W²' })).toHaveAttribute('aria-checked', 'true');
    expect(within(test).getByRole('radio', { name: 'S = k·ln W' })).toHaveAttribute('aria-checked', 'false');
    await user.keyboard('d'); // no fourth option: nothing changes
    expect(within(test).getByRole('radio', { name: 'S = k·W²' })).toHaveAttribute('aria-checked', 'true');

    await user.click(screen.getByRole('textbox', { name: 'Message' }));
    await user.keyboard('c');
    expect(within(test).getByRole('radio', { name: 'S = W / k' })).toHaveAttribute('aria-checked', 'false');
    expect(fake.calls.filter((c) => c.path.endsWith('/answer'))).toEqual([]); // picking sends nothing; Check does

    await user.click(within(test).getByRole('button', { name: 'Check' }));
    expect(await within(test).findByText('Not yet.')).toBeInTheDocument();
    expect(fake.calls.find((c) => c.path.endsWith('/answer'))?.body).toEqual({ item_id: 'q-1', choices: ['w0'] });
    test.focus();
    await user.keyboard('b'); // checked: keys pick nothing any more
    expect(within(test).getByRole('radio', { name: /S = k·ln W/ })).toHaveAttribute('aria-checked', 'false');
    expect(within(test).getByRole('radio', { name: /S = k·ln W/ }).closest('.kb-st-opt')).toHaveClass('is-ok');
  });

  it('the verdict names who checked it — the agent and its model (bug 1)', async () => {
    const world = studyWorld();
    world.judge = { verdict: 'right', missing: '', comment: '', checked_by: 'Codex · GPT-5.6-luna' };
    const { user } = await openChat(/Lecture 8 — test/, { world });
    const test = await screen.findByRole('region', { name: 'Test: Lecture 8 check' });
    await user.click(within(test).getByRole('button', { name: 'Next question' }));
    await user.click(within(test).getByRole('button', { name: 'Next question' }));
    await user.type(await within(test).findByRole('textbox', { name: 'Your answer' }), 'Logs add.');
    await user.click(within(test).getByRole('button', { name: 'Ask the agent to check' }));
    expect(await within(test).findByLabelText('Opinion of Codex · GPT-5.6-luna · not a fact', {}, { timeout: 5000 })).toBeInTheDocument();
    // Checked before key ideas existed: the old verdict word, softened.
    expect(within(test).getByText('Got it')).toBeInTheDocument();
  });

  it('P3-a: Full review — also right, your answer, how it could look, why it matters; I did say this, Count it', async () => {
    const { user, fake } = await openChat(/Lecture 8 — test/);
    const test = await screen.findByRole('region', { name: 'Test: Lecture 8 check' });
    await user.click(within(test).getByRole('button', { name: 'Next question' }));
    await user.click(within(test).getByRole('button', { name: 'Next question' }));
    await user.type(await within(test).findByRole('textbox', { name: 'Your answer' }), 'Because joined systems add up.');
    await user.click(within(test).getByRole('button', { name: 'Ask the agent to check' }));
    await user.click(await within(test).findByRole('button', { name: 'Full review' }, { timeout: 5000 }));
    const report = within(test).getByLabelText('Full review');
    const headings = within(report).getAllByRole('heading').map((h) => h.textContent);
    expect(headings).toEqual(['Also right in your answer', 'Your answer', 'How it could look', 'Why it matters']);
    expect(within(report).getByText('Codex’s opinion · not a fact')).toBeInTheDocument();
    expect(within(report).getByText('their arrangements multiply,')).toHaveClass('kb-st-rv__add');
    expect(within(report).getByText(/Underlined — what would round your answer out/)).toBeInTheDocument();
    expect(within(report).getByText('You were close: «joined systems».')).toBeInTheDocument();
    expect(within(report).getAllByText(/agent’s knowledge/).length).toBeGreaterThan(0);

    // «I did say this» on the missing idea: select words of the answer, then Recheck.
    const notes = within(report).getAllByRole('listitem').filter((li) => li.closest('ol'));
    const missing = notes.find((li) => li.textContent?.includes('A logarithm turns the product'))!;
    await user.click(within(missing).getByRole('button', { name: 'I did say this' }));
    await user.click(within(missing).getByRole('button', { name: 'Recheck' }));
    expect(within(missing).getByRole('alert')).toHaveTextContent('Select the words in your answer first.');
    const yours = within(report).getByText('Because joined systems add up.');
    const range = document.createRange();
    range.setStart(yours.firstChild!, 8);
    range.setEnd(yours.firstChild!, 29);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await user.click(within(missing).getByRole('button', { name: 'Recheck' }));
    await waitFor(() => expect(fake.calls.find((c) => c.path.endsWith('/recheck'))?.body)
      .toEqual({ item_id: 'q-3', idea_id: 'k3', words: 'joined systems add up' }));
    expect(await within(test).findByText(/what the logarithm does is still to add/)).toBeInTheDocument();

    // The agent didn't agree: the user may count it themselves; SKAZ recounts (2½ of 3 → Got it).
    const after = within(within(test).getByLabelText('Full review')).getAllByRole('listitem')
      .find((li) => li.textContent?.includes('A logarithm turns the product'))!;
    await user.click(within(after).getByRole('button', { name: 'Count it' }));
    expect(await within(test).findByText('counted by you')).toBeInTheDocument();
    expect(within(test).getAllByText('Got it').length).toBeGreaterThan(0);
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/kb/study/st-test/count')?.body)
      .toEqual({ item_id: 'q-3', idea_id: 'k3', counted: true });
  });

  it('the chat stays free while the agent checks an open answer', async () => {
    const world = studyWorld();
    world.judge = { verdict: 'right', missing: '', comment: '', hold: true };
    const { user } = await openChat(/Lecture 8 — test/, { world });
    const test = await screen.findByRole('region', { name: 'Test: Lecture 8 check' });
    await user.click(within(test).getByRole('button', { name: 'Next question' }));
    await user.click(within(test).getByRole('button', { name: 'Next question' }));
    await user.type(await within(test).findByRole('textbox', { name: 'Your answer' }), 'Logs add.');
    await user.click(within(test).getByRole('button', { name: 'Ask the agent to check' }));
    expect(await within(test).findByText('Codex is checking your answer…')).toBeInTheDocument();
    await user.click(screen.getByRole('textbox', { name: 'Message' }));
    await user.keyboard('while you check: why ln?');
    expect(screen.getByRole('button', { name: 'Send' })).not.toHaveAttribute('aria-disabled');
  });
});

// ---- the deck page, @ decks, "Make cards from these", the daily limit ----------------------------

describe('The deck page (S12)', () => {
  it('shows groups and cards; marks go to FSRS; Study opens the block beside the chat only (bug 1)', async () => {
    const user = userEvent.setup();
    const { fake, services } = renderKb({ world: studyWorld() });
    await screen.findByRole('region', { name: 'Chats' });
    act(() => services.ui.getState().openDocument({ type: 'page', id: 'p-deck' }));
    const groups = await screen.findByRole('list', { name: 'Cards by group' });
    expect(within(groups).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['New1', 'Learning1', 'Known1', 'Hard1']);
    const cards = screen.getByRole('grid', { name: 'Cards' });
    const row = within(cards).getByRole('row', { name: /What is a microstate\?/ });
    await user.click(within(row).getByRole('button', { name: 'Known' }));
    await waitFor(() => expect(within(groups).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['New0', 'Learning1', 'Known2', 'Hard1']));
    expect(fake.calls.find((c) => c.path === '/kb/study/decks/p-deck/marks')?.body).toEqual({ item_ids: ['d-4'], mark: 'known' });

    await user.click(screen.getByRole('button', { name: 'Hard first' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    const deck = within(panel).getByRole('region', { name: 'Flashcards: Thermodynamics' });
    expect(within(deck).getByText('1 left')).toBeInTheDocument();
    expect(within(deck).getByText(/Practice: doesn’t change your schedule/)).toBeInTheDocument();
    expect(fake.calls.find((c) => c.path === '/kb/study/decks/p-deck/study')?.body).toEqual({ mode: 'hard', card_ids: null });
    // No chat is made or opened for it, and there is no chat to take it back into: × only.
    expect(services.chats.getState().currentId).toBeNull();
    expect(services.chats.getState().list.map((c) => c.title)).not.toContain('Studied from the wiki');
    expect(within(studyRoute(deck)).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Close']);
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Flashcards and tests' })).toBeNull());
  });

  it('a deck opened from the wiki while a chat is open stays out of that chat, and goes on where it stopped (bug 1)', async () => {
    const { user, fake, services } = await openChat(/Lecture 8 — cards/);
    const centre = screen.getByRole('region', { name: 'Chat' });
    await within(centre).findByRole('region', { name: 'Flashcards: Lecture 8' });
    const openChatId = services.chats.getState().currentId;
    act(() => services.ui.getState().openDocument({ type: 'page', id: 'p-deck' }));
    const doc = await screen.findByRole('complementary', { name: 'Document' });
    await user.click(await within(doc).findByRole('button', { name: 'Study' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    const deck = within(panel).getByRole('region', { name: 'Flashcards: Thermodynamics' });
    expect(services.chats.getState().currentId).toBe(openChatId);
    expect(within(centre).queryByRole('region', { name: 'Flashcards: Thermodynamics' })).toBeNull();
    expect(within(centre).queryByRole('group', { name: 'Flashcards: Thermodynamics' })).toBeNull();
    expect(within(deck).queryByRole('button', { name: 'Smaller — back into the chat' })).toBeNull();
    const first = fake.calls.filter((c) => c.path === '/kb/study/decks/p-deck/study').length;
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Flashcards and tests' })).toBeNull());
    expect(within(centre).queryByRole('region', { name: 'Flashcards: Thermodynamics' })).toBeNull();

    act(() => services.ui.getState().openDocument({ type: 'page', id: 'p-deck' }));
    const docAgain = await screen.findByRole('complementary', { name: 'Document' });
    await user.click(await within(docAgain).findByRole('button', { name: 'Study' }));
    await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    expect(fake.calls.filter((c) => c.path === '/kb/study/decks/p-deck/study')).toHaveLength(first + 1);
    const thread = fake.world.chats.find((c) => c.id === 'chat-wiki-study')!;
    expect(thread.messages).toHaveLength(1); // the same block again, not a new one
  });

  it('decks come first in the @ list, as their own group', async () => {
    const user = userEvent.setup();
    renderKb({ world: studyWorld() });
    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.click(input);
    await user.keyboard('@thermo');
    const list = await screen.findByRole('listbox', { name: 'References' });
    const [first] = await within(list).findAllByRole('option');
    expect(within(list).getByText('Decks')).toBeInTheDocument();
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(first).toHaveTextContent('Thermodynamics');
    expect(Array.from(first!.querySelectorAll('u'), (letter) => letter.textContent).join('')).toBe('Thermo');
  });

  it('"Make cards from this" puts the request with the page as a token into the message field', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: studyWorld() });
    await screen.findByRole('region', { name: 'Chats' });
    act(() => services.ui.getState().openDocument({ type: 'page', id: 'p-entropy' }));
    await user.click(await screen.findByRole('button', { name: 'Page actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Make cards from this' }));
    const input = screen.getByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(input).toHaveTextContent('Make flashcards from Entropy'));
    expect(within(input).getByText('Entropy')).toHaveClass('kb-token--mention');
  });

  it('Settings → Wiki → New cards per day reads and saves the limit', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: studyWorld() });
    await screen.findByRole('navigation', { name: 'Sections' });
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true })); });
    const dialog = await screen.findByRole('region', { name: 'Settings' });
    await user.click(within(dialog).getByRole('button', { name: /^Wiki/ }));
    const field = await within(dialog).findByRole('spinbutton', { name: 'New cards per day' });
    await waitFor(() => expect(field).toHaveValue(20));
    await user.clear(field);
    await user.type(field, '5{Enter}');
    await waitFor(() => expect(fake.world.studyNewPerDay).toBe(5));
  });
});

// ---- 0.4.1 #12: mixed sets with agent-knowledge provenance ----------------------------------------

describe('Mixed study sets with agent-knowledge provenance (#12)', () => {
  it('flashcards show Not based on your materials under the question and answer before and after flip, grading, saving and reopening', async () => {
    const world = studyWorld();
    const deck = block(world, 'st-deck');
    deck.cards = [
      studyCard('c-agent', 'What is write skew?', 'Two transactions read one snapshot, update different rows, and break a shared constraint.',
        { basis: 'agent', citations: [] }),
      studyCard('c-src', 'How did Boltzmann write entropy?', 'S = k·ln W'),
    ];
    deck.total = 2;

    const { user, fake } = await openChat(/Lecture 8 — cards/, { world });
    const blockEl = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });

    // Before flip: agent card shows Not based on your materials under the question.
    const front = within(blockEl).getByRole('region', { name: 'Question' });
    expect(front).toHaveTextContent('What is write skew?');
    expect(within(front).getByText('Not based on your materials')).toBeInTheDocument();
    expect(front.querySelector('.s50c__front h2 + .kb-st-basis[data-basis="agent"]')).not.toBeNull();

    // Flip to back: Not based on your materials is shown under the answer, with no citation marks.
    await user.click(within(front).getByText('What is write skew?'));
    const back = await within(blockEl).findByRole('region', { name: 'Answer' });
    expect(back).toHaveTextContent('Two transactions read one snapshot');
    expect(within(back).getByText('Not based on your materials')).toBeInTheDocument();
    expect(back.querySelector('.s50c__a + .kb-st-basis[data-basis="agent"]')).not.toBeNull();
    expect(back.querySelector('.kb-cite')).toBeNull();

    // Flip back to question side via Space, skip (→) and bring back (←): provenance label stays on both sides.
    blockEl.focus();
    await user.keyboard(' ');
    expect(await within(blockEl).findByRole('region', { name: 'Question' })).toHaveTextContent('Not based on your materials');
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(within(blockEl).getByRole('region', { name: 'Question' })).toHaveTextContent('How did Boltzmann write entropy?'));
    expect(within(within(blockEl).getByRole('region', { name: 'Question' })).queryByText('Not based on your materials')).toBeNull();
    await user.keyboard('{ArrowLeft}');
    await waitFor(() => expect(within(blockEl).getByRole('region', { name: 'Question' })).toHaveTextContent('What is write skew?'));
    expect(within(within(blockEl).getByRole('region', { name: 'Question' })).getByText('Not based on your materials')).toBeInTheDocument();

    // Grade the agent card and move to the source-backed card.
    await user.click(within(blockEl).getByRole('button', { name: /I know this/ }));
    await waitFor(() => expect(within(blockEl).getByRole('region', { name: 'Question' })).toHaveTextContent('How did Boltzmann write entropy?'));
    const srcFront = within(blockEl).getByRole('region', { name: 'Question' });
    expect(within(srcFront).queryByText('Not based on your materials')).toBeNull();

    await user.click(within(srcFront).getByText('How did Boltzmann write entropy?'));
    const srcBack = await within(blockEl).findByRole('region', { name: 'Answer' });
    expect(within(srcBack).queryByText('Not based on your materials')).toBeNull();
    expect(within(srcBack).getByRole('button', { name: /Lecture 8/ })).toBeInTheDocument();

    // Save to Study, open DeckPage, and reopen for practice.
    await user.click(within(blockEl).getByRole('button', { name: 'Save to Study' }));
    await user.click(await within(blockEl).findByRole('button', { name: 'Open' }));
    const doc = await screen.findByRole('complementary', { name: 'Document' });
    const cardsGrid = await within(doc).findByRole('grid', { name: 'Cards' });
    const agentRow = within(cardsGrid).getByRole('row', { name: /What is write skew\?/ });
    const srcRow = within(cardsGrid).getByRole('row', { name: /How did Boltzmann write entropy\?/ });
    expect(within(agentRow).getByText('Not based on your materials')).toBeInTheDocument();
    expect(within(srcRow).queryByText('Not based on your materials')).toBeNull();

    // The Good grade scheduled the agent card for later. Reopen once it is due.
    const now = fake.world.now ? Date.parse(fake.world.now) : Date.now();
    fake.world.now = new Date(now + 2 * 86_400_000).toISOString();
    await user.click(within(doc).getByRole('button', { name: 'Study' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    const reopenedFront = within(panel).getByRole('region', { name: 'Question' });
    expect(reopenedFront).toHaveTextContent('What is write skew?');
    expect(within(reopenedFront).getByText('Not based on your materials')).toBeInTheDocument();
    await user.click(within(reopenedFront).getByText('What is write skew?'));
    const reopenedBack = await within(panel).findByRole('region', { name: 'Answer' });
    expect(within(reopenedBack).getByText('Not based on your materials')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: /I know this/ }));
    await waitFor(() => expect(within(panel).getByRole('region', { name: 'Question' })).toHaveTextContent('How did Boltzmann write entropy?'));
    expect(within(within(panel).getByRole('region', { name: 'Question' })).queryByText('Not based on your materials')).toBeNull();
  });

  it('test questions separate provenance from correctness and keep Not based on your materials before and after checking, saving and reopening', async () => {
    const world = studyWorld();
    const test = block(world, 'st-test');
    const legacySourceQ = {
      ...test.questions[0]!,
      basis: undefined,
      options: [
        { id: 'w0', text: 'S = k·W²', origin: 'agent' as const },
        { id: 'r0', text: 'S = k·ln W', origin: 'source' as const },
        { id: 'w1', text: 'S = W / k', origin: 'agent' as const },
      ],
    };
    test.questions = [
      {
        id: 'q-agent-choice', type: 'choice', question: 'Which anomaly is possible under snapshot isolation?',
        basis: 'agent', answers: ['Write skew'], citations: [], explanation: null, response: null,
        options: [
          { id: 'w0', text: 'Dirty read', origin: 'agent', right: false },
          { id: 'r0', text: 'Write skew', origin: 'agent', right: true },
          { id: 'w1', text: 'Lost update on restart', origin: 'agent', right: false },
        ],
      },
      {
        id: 'q-agent-multi', type: 'multi', question: 'Which two statements hold for write skew?',
        basis: 'agent', answers: ['Reads one snapshot', 'Updates different rows'], citations: [], explanation: null, response: null,
        options: [
          { id: 'r0', text: 'Reads one snapshot', origin: 'agent', right: true },
          { id: 'w0', text: 'Requires dirty reads', origin: 'agent', right: false },
          { id: 'r1', text: 'Updates different rows', origin: 'agent', right: true },
        ],
      },
      legacySourceQ,
      {
        id: 'q-agent-short', type: 'short', question: 'What is the short name for snapshot isolation?',
        basis: 'agent', answers: ['SI'], citations: [], explanation: null, response: null, options: [],
      },
    ];
    test.total = 4;

    const { user } = await openChat(/Lecture 8 — test/, { world });
    const testEl = await screen.findByRole('region', { name: 'Test: Lecture 8 check' });

    // Agent choice question: label is visible under the question before checking.
    expect(within(testEl).getByText('Which anomaly is possible under snapshot isolation?')).toBeInTheDocument();
    expect(within(testEl).getByText('Not based on your materials')).toBeInTheDocument();
    expect(testEl.querySelector('.kb-st-tq + .kb-st-basis[data-basis="agent"]')).not.toBeNull();

    // Pick the right option on the agent-basis choice question: graded right, never labelled "from source".
    await user.click(within(testEl).getByRole('radio', { name: 'Write skew' }));
    await user.click(within(testEl).getByRole('button', { name: 'Check' }));
    expect(await within(testEl).findByText('Got it.')).toBeInTheDocument();
    expect(within(testEl).getByText('Not based on your materials')).toBeInTheDocument();
    const rightRadio = within(testEl).getByRole('radio', { name: /Write skew/ });
    expect(rightRadio).toHaveClass('is-ok');
    expect(rightRadio).toHaveTextContent('Correct');
    expect(rightRadio).not.toHaveTextContent(/from source/i);
    expect(within(testEl).queryByText(/From the source/i)).toBeNull();

    // Agent multi question: picks both right options, graded right without "from source".
    await user.click(within(testEl).getByRole('button', { name: 'Next question' }));
    expect(await within(testEl).findByText('Which two statements hold for write skew?')).toBeInTheDocument();
    expect(within(testEl).getByText('Not based on your materials')).toBeInTheDocument();
    await user.click(within(testEl).getByRole('checkbox', { name: 'Reads one snapshot' }));
    await user.click(within(testEl).getByRole('checkbox', { name: 'Updates different rows' }));
    await user.click(within(testEl).getByRole('button', { name: 'Check' }));
    expect(await within(testEl).findByText('Got it.')).toBeInTheDocument();
    expect(within(testEl).getByText('Not based on your materials')).toBeInTheDocument();
    expect(within(testEl).getByRole('checkbox', { name: /Reads one snapshot/ })).not.toHaveTextContent(/from source/i);
    expect(within(testEl).queryByText(/From the source/i)).toBeNull();

    // Legacy source question: no agent provenance label, keeps "from source" and citation mark.
    await user.click(within(testEl).getByRole('button', { name: 'Next question' }));
    expect(await within(testEl).findByText('How did Boltzmann write entropy?')).toBeInTheDocument();
    expect(within(testEl).queryByText('Not based on your materials')).toBeNull();
    await user.click(within(testEl).getByRole('radio', { name: 'S = k·W²' }));
    await user.click(within(testEl).getByRole('button', { name: 'Check' }));
    expect(await within(testEl).findByText('Not yet.')).toBeInTheDocument();
    expect(within(testEl).getByRole('radio', { name: /S = k·ln W.*Correct · from source/ })).toBeInTheDocument();
    expect(within(testEl).getByText('From the source')).toBeInTheDocument();

    // Agent short question: keeps label before and after checking, never says "The source says".
    await user.click(within(testEl).getByRole('button', { name: 'Next question' }));
    expect(await within(testEl).findByText('What is the short name for snapshot isolation?')).toBeInTheDocument();
    expect(within(testEl).getByText('Not based on your materials')).toBeInTheDocument();
    await user.type(within(testEl).getByRole('textbox', { name: 'Your answer' }), 'MVCC');
    await user.click(within(testEl).getByRole('button', { name: 'Check' }));
    expect(await within(testEl).findByText('Not yet.')).toBeInTheDocument();
    expect(within(testEl).getByText('Not based on your materials')).toBeInTheDocument();
    expect(within(testEl).queryByText(/The source says/i)).toBeNull();
    expect(within(testEl).getByText(/Answer: «SI»/)).toBeInTheDocument();

    // Save to Study, open the saved TestPage, and reopen via Take the test.
    await user.click(within(testEl).getByRole('button', { name: 'See result' }));
    expect(await within(testEl).findByText('2 of 4')).toBeInTheDocument();
    const summaryRows = within(testEl).getAllByRole('listitem');
    expect(summaryRows).toHaveLength(4);
    for (const i of [0, 1, 3]) {
      expect(within(summaryRows[i]!).getByText('Not based on your materials')).toBeVisible();
    }
    expect(within(summaryRows[2]!).queryByText('Not based on your materials')).toBeNull();
    await user.click(within(summaryRows[0]!).getByRole('button', { name: 'Review' }));
    expect(await within(testEl).findByText('Which anomaly is possible under snapshot isolation?')).toBeInTheDocument();
    expect(within(testEl).getByText('Not based on your materials')).toBeInTheDocument();
    expect(within(testEl).getByRole('radio', { name: /Write skew/ })).not.toHaveTextContent(/from source/i);
    await user.click(within(testEl).getByRole('button', { name: 'Back to result' }));

    await user.click(within(testEl).getByRole('button', { name: 'Save to Study' }));
    await user.click(await within(testEl).findByRole('button', { name: 'Open' }));
    const doc = await screen.findByRole('complementary', { name: 'Document' });
    const list = await within(doc).findByRole('list', { name: 'Questions' });
    const items = within(list).getAllByRole('listitem');
    expect(within(items[0]!).getByText('Not based on your materials')).toBeInTheDocument();
    expect(within(items[1]!).getByText('Not based on your materials')).toBeInTheDocument();
    expect(within(items[2]!).queryByText('Not based on your materials')).toBeNull();
    expect(within(items[3]!).getByText('Not based on your materials')).toBeInTheDocument();

    await user.click(within(doc).getByRole('button', { name: 'Take the test' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    const reopenedTest = within(panel).getByRole('region', { name: 'Test: Lecture 8 check' });
    expect(within(reopenedTest).getByText('Which anomaly is possible under snapshot isolation?')).toBeInTheDocument();
    expect(within(reopenedTest).getByText('Not based on your materials')).toBeInTheDocument();
    await user.click(within(reopenedTest).getByRole('radio', { name: 'Write skew' }));
    await user.click(within(reopenedTest).getByRole('button', { name: 'Check' }));
    expect(await within(reopenedTest).findByText('Got it.')).toBeInTheDocument();
    expect(within(reopenedTest).getByText('Not based on your materials')).toBeInTheDocument();
    expect(within(reopenedTest).getByRole('radio', { name: /Write skew/ })).not.toHaveTextContent(/from source/i);
  });

  it('source-only sets never show Not based on your materials before or after grading, saving and reopening', async () => {
    const world = studyWorld();
    const { user } = await openChat(/Lecture 8 — test/, { world });
    const testEl = await screen.findByRole('region', { name: 'Test: Lecture 8 check' });

    expect(within(testEl).queryByText('Not based on your materials')).toBeNull();
    await user.click(within(testEl).getByRole('radio', { name: 'S = k·ln W' }));
    await user.click(within(testEl).getByRole('button', { name: 'Check' }));
    expect(await within(testEl).findByText('Got it.')).toBeInTheDocument();
    expect(within(testEl).queryByText('Not based on your materials')).toBeNull();
    expect(within(testEl).getByRole('radio', { name: /S = k·ln W.*Correct · from source/ })).toBeInTheDocument();
    expect(within(testEl).getByText('From the source')).toBeInTheDocument();

    await user.click(within(testEl).getByRole('button', { name: 'Save to Study' }));
    await user.click(await within(testEl).findByRole('button', { name: 'Open' }));
    const doc = await screen.findByRole('complementary', { name: 'Document' });
    expect(within(doc).queryByText('Not based on your materials')).toBeNull();
    const list = await within(doc).findByRole('list', { name: 'Questions' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);

    await user.click(within(doc).getByRole('button', { name: 'Take the test' }));
    const panel = await screen.findByRole('complementary', { name: 'Flashcards and tests' });
    const reopenedTest = within(panel).getByRole('region', { name: 'Test: Lecture 8 check' });
    expect(within(reopenedTest).queryByText('Not based on your materials')).toBeNull();
    await user.click(within(reopenedTest).getByRole('radio', { name: 'S = k·ln W' }));
    await user.click(within(reopenedTest).getByRole('button', { name: 'Check' }));
    expect(await within(reopenedTest).findByText('Got it.')).toBeInTheDocument();
    expect(within(reopenedTest).queryByText('Not based on your materials')).toBeNull();
    expect(within(reopenedTest).getByRole('radio', { name: /S = k·ln W.*Correct · from source/ })).toBeInTheDocument();
  });
});

it('[feature:study.cards] reveals hints one word at a time and grades the answer after a skip', async () => {
  const { user, fake } = await openChat(/Lecture 8 — cards/);
  const deck = await screen.findByRole('region', { name: 'Flashcards: Lecture 8' });
  const view = within(deck);
  deck.focus();
  await user.keyboard('h');
  expect(view.getByRole('region', { name: 'Question' })).toHaveTextContent('S…');
  await user.click(view.getByRole('button', { name: 'Hint' }));
  expect(view.getByRole('region', { name: 'Question' })).toHaveTextContent('S =…');
  await user.click(view.getByRole('button', { name: /Skip —/ }));
  await waitFor(() => expect(view.getByRole('region', { name: 'Question' })).toHaveTextContent('Why a logarithm?'));
  expect(view.queryByText('S =…')).toBeNull();
  await user.click(view.getByRole('button', { name: 'Show answer' }));
  const grades = await view.findByRole('group', { name: 'How well did you remember?' });
  expect(within(grades).getAllByRole('button').map((b) => b.getAttribute('aria-keyshortcuts'))).toEqual(['1', '2', '3', '4']);
  await waitFor(() => expect(within(grades).getByRole('button', { name: /^Hard/ })).toBeEnabled());
  deck.focus();
  await user.keyboard('2');
  await waitFor(() => expect(view.getByText('2 left')).toBeVisible());
  expect(fake.calls.find((c) => c.path.endsWith('/grade'))?.body).toEqual({ item_id: 'c-2', grade: 'hard' });
  await user.click(view.getByRole('button', { name: 'Show answer' }));
  await user.click(await view.findByRole('button', { name: /^Easy/ }));
  await waitFor(() => expect(view.getByText('1 left')).toBeVisible());
  expect(view.getByRole('region', { name: 'Question' })).toHaveTextContent('How did Boltzmann write entropy?');
});

it('[feature:study.cards] starts five active cards and asks about one without sending the draft', async () => {
  const user = userEvent.setup();
  const world = studyWorld();
  const cards = world.decks!['p-deck']!.cards;
  cards[0]!.due = '2020-01-01T00:00:00Z';
  cards.push(...['d-5', 'd-6', 'd-7'].map((id) => ({ ...cards[0]!, id })));
  cards[1]!.suspended = true;
  const { fake, services } = renderKb({ world });
  await screen.findByRole('region', { name: 'Chats' });
  act(() => services.ui.getState().openDocument({ type: 'page', id: 'p-deck' }));
  await user.click(await screen.findByRole('button', { name: 'Just 5 cards' }));
  const deck = within(await screen.findByRole('region', { name: 'Flashcards: Thermodynamics' }));
  expect(deck.getByText('5 left')).toBeVisible();
  expect(fake.calls.find((c) => c.path.endsWith('/study/review'))?.body).toEqual({
    mode: 'due', limit: 5, page_ids: ['p-deck'],
  });
  await user.click(deck.getByRole('button', { name: 'Unclear? Ask about this card' }));
  const chat = screen.getByRole('region', { name: 'Chat' });
  await waitFor(() => expect(within(chat).getByRole('textbox', { name: 'Message' })).toHaveTextContent('Explain this card: How did Boltzmann write entropy?'));
  expect(fake.calls.some((c) => c.method === 'POST' && c.path.endsWith('/messages'))).toBe(false);
});

it('[feature:study.test] checks a response, skips two, and creates a deck from exactly those misses', async () => {
  const { user, fake } = await openChat(/Lecture 8 — test/);
  const test = within(await screen.findByRole('region', { name: 'Test: Lecture 8 check' }));
  await user.click(test.getByRole('radio', { name: 'S = k·ln W' }));
  await user.click(test.getByRole('button', { name: 'Check' }));
  await test.findByText('Got it.');
  await user.click(test.getByRole('button', { name: 'Next question' }));
  await test.findByText('What letter stands for the number of microstates?');
  await user.click(test.getByRole('button', { name: 'Skip' }));
  await test.findByText('Explain why entropy uses a logarithm.');
  await user.click(test.getByRole('button', { name: 'Skip' }));
  await user.click(await test.findByRole('button', { name: 'Make cards from the misses' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'New deck' }));
  expect(await dialog.findByText('What letter stands for the number of microstates?')).toBeVisible();
  expect(dialog.getByText('Explain why entropy uses a logarithm.')).toBeVisible();
  expect(dialog.queryByText('How did Boltzmann write entropy?')).toBeNull();
  await user.click(dialog.getByRole('button', { name: 'Make 2 cards' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New deck' })).toBeNull());
  expect(fake.calls.find((c) => c.path === '/kb/study/decks')?.body).toMatchObject({ sources: ['st-test'], kind: 'qa', count: null });
  expect(Object.values(fake.world.decks ?? {}).find((d) => d.title === 'Lecture 8 check')?.cards.map((c) => c.answer))
    .toEqual(['W', 'So that the entropies of independent systems add up.']);
});

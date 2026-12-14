import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';
import { finishAnswer } from '../test/fakeKb';
import { toHits } from './CommandK';
import { openTarget } from '../state/document';

const openK = async () => {
  await screen.findByRole('navigation', { name: 'Sections' });
  fireEvent.keyDown(window, { key: 'k', metaKey: true });
  return screen.findByRole('dialog', { name: 'Search' });
};

describe('⌘K', () => {
  it('shows library hits while the chat directory is pending and clears stale hits on input', async () => {
    renderKb({ world: chatWorld() });
    const dialog = await openK();
    const input = within(dialog).getByRole('combobox');
    const directory = await import('../state/bbChatDirectory');
    const spy = vi.spyOn(directory, 'chatDirectory').mockReturnValueOnce(new Promise(() => {}));
    try {
      fireEvent.change(input, { target: { value: 'entropy' } });
      await waitFor(() => expect(within(dialog).getAllByRole('option').length).toBeGreaterThan(2));
      expect(spy).toHaveBeenCalled();
      fireEvent.change(input, { target: { value: 'zzqqxx' } });
      expect(within(dialog).getAllByRole('option')).toHaveLength(1);
      expect(await within(dialog).findByText('Nothing found for “zzqqxx”.')).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });

  it('never shows "Nothing found" before the answer for that query has arrived (QA E8)', async () => {
    renderKb({ world: chatWorld() });
    const dialog = await openK();
    const seen: Array<string> = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => seen.push(node.textContent ?? ''));
      }
    });
    observer.observe(dialog, { childList: true, subtree: true, characterData: true });
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'entropy' } });
    await waitFor(() => expect(within(dialog).getAllByRole('option').length).toBeGreaterThan(2));
    observer.takeRecords().forEach((record) => record.addedNodes.forEach((node) => seen.push(node.textContent ?? '')));
    observer.disconnect();
    expect(seen.filter((text) => text.includes('Nothing found'))).toEqual([]);
    // A query that really has no hits still says so once its answer is in.
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'zzqqxx' } });
    expect(await within(dialog).findByText('Nothing found for “zzqqxx”.')).toBeInTheDocument();
  });

  it('a failing text index says search is unavailable, never "Nothing found" (L1)', async () => {
    const world = chatWorld();
    world.searchDegraded = true;
    renderKb({ world });
    const dialog = await openK();
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'zzqqxx' } });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('isn’t available right now');
    expect(within(dialog).queryByText(/Nothing found/)).not.toBeInTheDocument();
  });

  it('↑/↓ keep the highlighted result on screen in a long list (L5)', async () => {
    const scrolled: Array<string> = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this.id); };
    try {
      renderKb({ world: chatWorld() });
      const dialog = await openK();
      fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'entropy' } });
      await waitFor(() => expect(within(dialog).getAllByRole('option').length).toBeGreaterThan(2));
      fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'ArrowDown' });
      const active = within(dialog).getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')!;
      await waitFor(() => expect(scrolled).toContain(active.id));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('[feature:shell.palette] ⌘K and the rail button open it; sections with counts, three per section in All, matches marked', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    const dialog = await openK();
    const input = within(dialog).getByRole('combobox', { name: 'Search the wiki, materials and chats' });
    expect(input).toHaveFocus();
    await user.type(input, 'entrop');
    const tabs = within(dialog).getByRole('tablist', { name: 'Sections' });
    await waitFor(() => expect(within(tabs).getByRole('tab', { name: /Wiki/ })).toHaveTextContent('Wiki5'));
    expect(within(tabs).getByRole('tab', { name: /Chats/ })).toHaveTextContent('Chats2');
    const list = within(dialog).getByRole('listbox', { name: 'Results' });
    // At most three per section in "All", plus the "Ask the agent" row.
    expect(within(list).getAllByRole('option').length).toBeLessThanOrEqual(3 * 3 + 1);
    expect(list.querySelectorAll('mark.kb-hl').length).toBeGreaterThan(0);
    expect(within(list).getByRole('option', { name: /Ask the agent: “entrop”/ })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Search or ask' }));
    expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument();
  });

  it('↓ and Enter open the chosen result on the right; Tab switches the section', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: chatWorld() });
    const dialog = await openK();
    await user.type(within(dialog).getByRole('combobox'), 'entropy');
    await waitFor(() => expect(within(dialog).getAllByRole('option').length).toBeGreaterThan(2));
    await user.keyboard('{Tab}');
    expect(within(dialog).getByRole('tab',{name:/Materials/})).toHaveAttribute('aria-selected','true');
    await user.keyboard('{Tab}');
    expect(within(dialog).getByRole('tab', { name: /Wiki/ })).toHaveAttribute('aria-selected', 'true');
    expect(within(dialog).getAllByRole('option')[0]).toHaveAccessibleName(/Ask the agent/);
    await user.keyboard('{ArrowDown}');
    const first = within(dialog).getAllByRole('option')[1]!;
    expect(first).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument());
    expect(openTarget(services.ui.getState())).toMatchObject({ type: 'page', id: 'p-entropy' });
  });

  it('⌘Enter asks the agent: a new chat with the query sent', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    const dialog = await openK();
    await user.type(within(dialog).getByRole('combobox'), 'why log in loss');
    expect(within(dialog).getByRole('option', { name: /Ask the agent: “why log in loss”\s*in a new chat/ })).toBeInTheDocument();
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument());
    await waitFor(() => expect(fake.calls.find((c) => c.method === 'POST' && /\/messages$/.test(c.path))?.body).toMatchObject({ text: 'why log in loss' }));
  });

  it('a draft in the field is never mixed into the question nor sent, and is still there afterwards (QA D3/A22)', async () => {
    const user = userEvent.setup();
    const { fake, services } = renderKb({ world: chatWorld() });
    await screen.findByRole('navigation', { name: 'Sections' });
    await user.click(screen.getByTestId('message-input'));
    await user.keyboard('DRAFT-X half written');
    const dialog = await openK();
    await user.type(within(dialog).getByRole('combobox'), 'hello search');
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument());
    const sent = () => fake.calls.filter((c) => c.method === 'POST' && /\/messages$/.test(c.path)).map((c) => c.body && typeof c.body === 'object' && 'text' in c.body ? c.body.text : undefined);
    await waitFor(() => expect(sent()).toEqual(['hello search']));
    // The question went to a new chat; its field is empty, New chat still holds the draft.
    await waitFor(() => expect(services.chats.getState().currentId).not.toBeNull());
    expect(screen.getByTestId('message-input')).toHaveTextContent(/^$/);
    services.chats.getState().open(null);
    await waitFor(() => expect(screen.getByTestId('message-input')).toHaveTextContent('DRAFT-X half written'));
    expect(sent()).toEqual(['hello search']);
  });

  it('from an open chat with no agent: nothing is sent or lost — the reason and its fix stay in the palette (QA D2/D6)', async () => {
    const user = userEvent.setup();
    const w = chatWorld();
    w.agents.default = 'hermes';
    const { fake, services } = renderKb({ world: w });
    const chatId = w.chats[0]!.id;
    services.chats.getState().open(chatId);
    const dialog = await openK();
    await user.type(within(dialog).getByRole('combobox'), 'What is entropy');
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Hermes Agent can’t answer now: Hermes Agent isn’t installed.');
    expect(within(dialog).getByRole('combobox')).toHaveValue('What is entropy');
    expect(fake.calls.some((c) => c.method === 'POST' && /\/messages$/.test(c.path))).toBe(false);
    expect(services.chats.getState().currentId).toBe(chatId);
    await user.click(within(dialog).getByRole('button', { name: 'Install in Settings…' }));
    expect(services.ui.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'conn', searchOpen: false });
  });

  it('a chat result opens the chat', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    const dialog = await openK();
    await user.type(within(dialog).getByRole('combobox'), 'regularisation');
    await waitFor(() => expect(within(dialog).getAllByRole('option').length).toBeGreaterThan(1));
    // Matches are split into <mark>s, so find the row by its text.
    await user.click(within(dialog).getAllByRole('option').find((o) => o.textContent?.includes('Compare regularisation approaches'))!);
    expect(await screen.findByRole('heading', { name: 'Compare regularisation approaches' })).toBeInTheDocument();
  });

  it('keeps an unsent Hermes query in Search and lets the user choose a different agent without sending it', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.agents.default = 'hermes';
    Object.assign(world.agents.agents.find((a) => a.id === 'hermes')!, { state: 'ready', signed_in: true, installed: true });
    world.hold = true;
    const { fake, services } = renderKb({ world });
    const dialog = await openK();
    const input = within(dialog).getByRole('combobox');
    await user.type(input, 'Keep this search query');
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    const sent = () => fake.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/messages'));
    await waitFor(() => expect(sent()).toHaveLength(1));
    const id = sent()[0]!.path.split('/')[3]!;
    const chat = fake.world.chats.find((c) => c.id === id)!;
    const assistant = chat.messages.at(-1)!;
    const rejected = { ...assistant, state: 'failed' as const, failure: {
      code: 'HERMES_FALLBACK_POLICY_UNAVAILABLE' as const, kind: 'incompatible' as const, retry_at: null,
      message: 'This version of Hermes can’t exclude disabled providers. Your request wasn’t sent.',
    } };
    act(() => {
      chat.messages[chat.messages.length - 1] = rejected;
      chat.state = 'idle';
      fake.world.chatEvents[id]!.push({ seq: ++chat.cursor, type: 'state', message_id: assistant.id, message: rejected });
    });
    expect(await within(dialog).findByRole('alert', {}, { timeout: 5000 })).toHaveTextContent('Your request wasn’t sent.');
    expect(input).toHaveValue('Keep this search query');
    expect(services.chats.getState().currentId).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Choose another agent' }));
    await user.click(within(await screen.findByRole('menu', { name: 'Search agent and model' }))
      .getByRole('menuitemradio', { name: 'GPT-5.6-luna' }));
    expect(sent()).toHaveLength(1);
    expect(input).toHaveValue('Keep this search query');
    await user.click(input);
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    await waitFor(() => expect(sent()).toHaveLength(2));
    const success = fake.world.chats.find((c) => c.id === sent()[1]!.path.split('/')[3])!;
    expect(success.engine).toBe('codex');
    expect(sent()[1]!.body).toMatchObject({ text: 'Keep this search query' });
    await act(async () => { finishAnswer(fake.world, success.id); });
  }, 12_000);

  it('a page and its blocks are one row; fragments of one material are one row', () => {
    const hits = toHits({
      query: 'e', counts: { wiki: 0, materials: 0, chats: 0 }, degraded: false,
      pages: [{ id: 'p1', title: 'Entropy', kind: 'concept', matched_alias: null }],
      blocks: [
        { page_id: 'p1', page_title: 'Entropy', page_kind: 'concept', block_id: 'b1', kind: 'from_source', owner: 'agent', snippet: [] },
        { page_id: 'p2', page_title: 'Notes', page_kind: 'note', block_id: 'b2', kind: 'from_source', owner: 'agent', snippet: [] },
      ],
      fragments: [
        { material_id: 'm1', material_title: 'Lecture', material_kind: 'recording', seg: 1, start_ms: 1000, page: null, snippet: [] },
        { material_id: 'm1', material_title: 'Lecture', material_kind: 'recording', seg: 2, start_ms: 2000, page: null, snippet: [] },
      ],
      materials: [],
    }, null);
    expect(hits.map((h) => h.key)).toEqual(['p-p1', 'b-p2-b2', 'f-m1-1']);
    expect(hits[0]?.open).toEqual({ doc: { type: 'page', id: 'p1', block_id: 'b1' } });
  });

  it('keeps a matching title and jumps to the best passage of that material', () => {
    const hits = toHits({
      query: 'lesson', counts: { wiki: 0, materials: 1, chats: 0 }, degraded: false,
      pages: [], blocks: [],
      fragments: [
        { material_id: 'm1', material_title: 'Lesson', material_kind: 'pdf', seg: 4, start_ms: null, page: 3, snippet: [] },
      ],
      materials: [
        { id: 'm1', title: 'Lesson', kind: 'pdf', folder_id: 'inbox', folder_name: 'Inbox', created_at: '2026-11-18T10:00:00Z', snippet: [] },
      ],
    }, null);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.open).toEqual({ doc: { type: 'material', id: 'm1', seg: 4 } });
    expect(hits[0]?.meta).toContain('p. 3');
  });

  it('maps docx and image material hits to their truthful icons', () => {
    const hits = toHits({
      query: 'c', counts: { wiki: 0, materials: 0, chats: 0 }, degraded: false,
      pages: [],
      blocks: [],
      fragments: [
        { material_id: 'm-docx', material_title: 'Notes', material_kind: 'docx', seg: 1, start_ms: null, page: null, snippet: [] },
      ],
      materials: [
        { id: 'm-img', title: 'Chart', kind: 'image', folder_id: 'inbox', folder_name: 'Inbox', created_at: '2026-11-18T10:00:00Z', snippet: [] },
      ],
    }, null);
    expect(hits.map((h) => [h.key, h.icon])).toEqual([
      ['m-m-img', 'image'],
      ['f-m-docx-1', 'pdf'],
    ]);
  });
});

it('[feature:shell.palette] opens from the title bar, previews library suggestions and jumps to a page', async () => {
  const user = userEvent.setup();
  const { services, fake } = renderKb({ world: chatWorld() });
  await user.click(await screen.findByRole('button', { name: 'Search or ask' }));
  const palette = within(await screen.findByRole('dialog', { name: 'Search' }));
  const first = fake.world.pages[0]!;
  const row = (await palette.findByText(first.title, { selector: '.ps-row .t > span' })).closest('[role=option]')!;
  await user.hover(row);
  expect(row).toHaveAttribute('aria-selected', 'true');
  expect(document.querySelector('.ps-pv')).toHaveTextContent(first.title);
  await user.click(row);
  expect(openTarget(services.ui.getState())).toMatchObject({ type: 'page', id: first.id });
});

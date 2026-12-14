import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { addMaterial, chooseMaterial } from '../test/addMaterial';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';
import { quoteAttrs, readSelectionQuote } from '../ui/Selection';
import { insertToken, serialize } from './editor';

const capture = { stop: vi.fn(async () => ({ wav: new ArrayBuffer(48), seconds: 2 })), cancel: vi.fn() };
vi.mock(import('./dictation'), async (load) => ({
  ...(await load()),
  startCapture: vi.fn(async () => capture),
}));

const ready = async () => {
  await within(screen.getByRole('region', { name: 'Chats' })).findByRole('region', { name: 'Pinned' });
  return screen.getByTestId('message-input');
};
const sentBody = (calls: Array<{ method: string; path: string; body?: unknown }>) =>
  calls.filter((c) => c.method === 'POST' && /\/messages$/.test(c.path)).at(-1)?.body;

const notes = () => screen.queryAllByRole('note').map((n) => n.textContent ?? '');

describe('Message field', () => {
  it('lets the user queue three SDK messages in order while the first turn is active', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: chatWorld() });
    await user.click(await screen.findByRole('button', { name: /Why is there a logarithm/ }));
    const store = services.chats;
    await waitFor(() => expect(store.getState().chats.c1?.chat?.messages.length).toBeGreaterThan(0));
    const open = store.getState().chats.c1!;
    const send = vi.fn<ReturnType<typeof store.getState>['send']>().mockResolvedValue({ ok: true, value: 'c1' });
    act(() => store.setState({ send, chats: { ...store.getState().chats, c1: {
      ...open, bbSource: 'bb', chat: { ...open.chat!, state: 'answering' },
    } } }));
    expect(screen.getByRole('button', { name: 'Stop the answer' })).toBeEnabled();
    const editor = screen.getByTestId('message-input');
    const questions = ['Read the next passage', 'Compare the two examples', 'List the sources'];
    for (const question of questions) {
      editor.textContent = question;
      fireEvent.input(editor);
      await user.click(screen.getByRole('button', { name: 'Queue message' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Stop the answer' })).toBeEnabled());
    }
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(questions);
  });

  beforeEach(() => { capture.stop.mockClear(); capture.cancel.mockClear(); });

  it('↑/↓ in the @ list keep the highlighted reference on screen (bug 8, 2026-10-26)', async () => {
    const scrolled: Array<string> = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this.id); };
    try {
      const user = userEvent.setup();
      renderKb({ world: chatWorld() });
      const input = await ready();
      await user.click(input);
      await user.keyboard('Explain @e');
      const popup = await screen.findByTestId('mention-popup');
      await waitFor(() => expect(within(popup).getAllByRole('option').length).toBeGreaterThan(1));
      await user.keyboard('{ArrowDown}');
      const active = within(popup).getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')!;
      expect(active.id).toMatch(/-1$/);
      await waitFor(() => expect(scrolled).toContain(active.id));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('[feature:chat.mention] @ suggests Wiki · Materials · Chats; the choice becomes a token and is sent as a mention', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    const input = await ready();
    await user.click(input);
    await user.keyboard('Explain @Entr');
    const popup = await screen.findByTestId('mention-popup');
    const list = within(popup).getByRole('listbox', { name: 'References' });
    await waitFor(() => expect(within(list).getAllByRole('option').length).toBeGreaterThan(0));
    expect(within(list).getByRole('option', { name: /^Wiki\s*Entropy\s*concept/i })).toBeInTheDocument();
    expect(within(list).getAllByRole('option', { name: /^Material/ }).length).toBeGreaterThan(0);
    expect(within(list).getByRole('option', { name: /^Chat/ })).toBeInTheDocument();
    await user.click(within(popup).getByRole('tab', { name: 'Wiki' }));
    expect(within(list).getByRole('option', { name: /^Wiki\s*Entropy\s*concept/i, selected: true })).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-activedescendant');
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('mention-popup')).not.toBeInTheDocument();
    const token = input.querySelector('.kb-token--mention')!;
    expect(token).toHaveTextContent('Entropy');
    expect(token).toHaveAttribute('contenteditable', 'false');
    await user.keyboard('please{Enter}');
    await waitFor(() => expect(sentBody(fake.calls)).toBeDefined());
    expect(sentBody(fake.calls)).toMatchObject({
      text: 'Explain Entropy please',
      mentions: [{ type: 'page', id: 'p-entropy', title: 'Entropy' }],
    });
  });

  it('[feature:chat.mention] filters @ references by type and removes the picked token from the sent message', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    const input = await ready();
    await user.click(input);
    await user.keyboard('Please explain @entr');
    const popup = within(await screen.findByTestId('mention-popup'));
    await popup.findByRole('option', { name: /^Material\s*Lecture 8 — entropy/ });
    await user.keyboard('{Tab}');
    expect(popup.getByRole('tab', { name: 'Materials' })).toHaveAttribute('aria-selected', 'true');
    expect(popup.queryByRole('option', { name: /^Wiki/ })).toBeNull();
    await user.click(popup.getByRole('tab', { name: 'Wiki' }));
    await user.keyboard('{Enter}');
    await user.click(within(input).getByRole('button', { name: 'Remove Entropy' }));
    expect(input.querySelector('.kb-token--mention')).toBeNull();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(sentBody(fake.calls)).toMatchObject({ mentions: [], text: 'Please explain ' }));
  });

  it('agent picker lists only connected agents as choosable; switching in a chat leaves a record', async () => {
    const user = userEvent.setup();
    const { fake, services } = renderKb({ world: chatWorld() });
    await user.click(await within(screen.getByRole('region', { name: 'Chats' })).findByRole('button', { name: /Why is there a logarithm/ }));
    const picker = await screen.findByTestId('agent-picker');
    await waitFor(() => expect(picker).toHaveAccessibleName(/Claude Code, Opus 5\.5/));
    await user.click(picker);
    const menu = await screen.findByRole('menu', { name: 'Agent and model' });
    const agents = within(within(menu).getByRole('group', { name: 'Agent' }));
    const hermes = agents.getByRole('button', { name: 'Hermes Agent', pressed: false });
    expect(hermes).toHaveTextContent(/Hermes Agent isn.t installed/i);
    expect(within(menu).getByText('A new agent gets this whole chat as context.')).toBeInTheDocument();
    await user.click(agents.getByRole('button', { name: 'Codex' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'PATCH', path: '/kb/chats/c1', body: { engine: 'codex', model: 'gpt-5.6-luna', effort: 'medium' } })));
    expect(await screen.findByText('Switched to Codex', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(within(menu).getByRole('radio', { name: 'Medium', checked: true })).toBeInTheDocument();
    expect(within(menu).getByRole('button', { name: 'GPT-5.6-luna', pressed: true })).toBeInTheDocument();
    await user.click(hermes);
    expect(services.ui.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'conn' });
    expect(fake.calls.filter((c) => c.method === 'PATCH' && c.path === '/kb/chats/c1')).toHaveLength(1);
  });

  it('a model change leaves a record in the chat; an effort change leaves none (2026-10-21)', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    await user.click(await within(screen.getByRole('region', { name: 'Chats' })).findByRole('button', { name: /Why is there a logarithm/ }));
    const picker = await screen.findByTestId('agent-picker');
    await waitFor(() => expect(picker).toHaveAccessibleName(/Claude Code, Opus 5\.5/));
    await user.click(picker);
    const reasoning = within(await screen.findByRole('radiogroup', { name: 'Reasoning' }));
    expect(reasoning.getByRole('radio', { name: 'Medium' })).toBeChecked();
    await user.click(reasoning.getByRole('radio', { name: 'High' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'PATCH', path: '/kb/chats/c1', body: expect.objectContaining({ effort: 'high' }) })));
    await waitFor(() => expect(reasoning.getByRole('radio', { name: 'High' })).toBeChecked());
    expect(notes().filter((t) => /effort/i.test(t))).toEqual([]);
    await user.click(within(screen.getByRole('group', { name: 'Model' })).getByRole('button', { name: 'Sonnet 5.5' }));
    expect(await screen.findByText('Model changed to claude-sonnet-5-5', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(notes().filter((t) => /effort/i.test(t))).toEqual([]);
  });

  it('a chat on the agent’s own model shows that model and offers its effort (bug 5)', async () => {
    const user = userEvent.setup();
    const w = chatWorld();
    Object.assign(w.chats.find((c) => c.id === 'c1')!, { engine: 'codex', model: null, effort: null });
    const { fake } = renderKb({ world: w });
    await user.click(await within(screen.getByRole('region', { name: 'Chats' })).findByRole('button', { name: /Why is there a logarithm/ }));
    const picker = await screen.findByTestId('agent-picker');
    await waitFor(() => expect(picker).toHaveTextContent('Codex · GPT-5.6-luna'));
    await user.click(picker);
    const reasoning = within(await screen.findByRole('radiogroup', { name: 'Reasoning' }));
    expect(reasoning.getByRole('radio', { name: 'Medium' })).toBeChecked();
    await user.click(reasoning.getByRole('radio', { name: 'High' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({
      method: 'PATCH', path: '/kb/chats/c1', body: { engine: 'codex', model: null, effort: 'high' } })));
    await waitFor(() => expect(reasoning.getByRole('radio', { name: 'High' })).toBeChecked());
  });

  it('an agent that can’t answer is refused with its reason; nothing is swapped silently', async () => {
    const user = userEvent.setup();
    const state = chatWorld();
    state.agents.agents.find((a) => a.id === 'codex')!.state = 'signed_out';
    const { fake } = renderKb({ world: state });
    await user.click(await within(screen.getByRole('region', { name: 'Chats' })).findByRole('button', { name: /Why is there a logarithm/ }));
    const picker = await screen.findByTestId('agent-picker');
    await user.click(picker);
    const codex = within(await screen.findByRole('menu', { name: 'Agent and model' })).getByRole('button', { name: 'Codex' });
    expect(codex).toHaveTextContent(/sign/i);
    await user.click(codex);
    expect(fake.calls.some((c) => c.method === 'PATCH')).toBe(false);
    expect(picker).toHaveAccessibleName(/Claude Code/);
  });

  it('@ with several words keeps narrowing; words that match nothing are just text (QA D8)', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    const input = await ready();
    await user.click(input);
    await user.keyboard('@Lecture 8');
    const popup = await screen.findByTestId('mention-popup');
    await waitFor(() => expect(within(popup).getAllByRole('option').map((o) => o.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('Lecture 8')])));
    await waitFor(() => expect(within(popup).getAllByRole('option').every((o) => /lecture 8/i.test(o.textContent ?? ''))).toBe(true));
    await user.keyboard('{Enter}');
    expect(input.querySelector('.kb-token--mention')).toHaveTextContent(/Lecture 8/);
    await user.keyboard(' @Lecture zzz');
    await waitFor(() => expect(screen.queryByTestId('mention-popup')).not.toBeInTheDocument());
  });

  it('a mentioned material deleted before sending: the token is marked deleted and the message isn’t sent with it (QA B8)', async () => {
    const user = userEvent.setup();
    const { fake, services } = renderKb({ world: chatWorld() });
    const input = await ready();
    await user.click(input);
    await user.keyboard('Explain ');
    act(() => services.composer.getState().push([{ kind: 'mention', ref: { type: 'material', id: 'm1', title: 'Lecture 8 — entropy' } }]));
    await waitFor(() => expect(input.querySelector('.kb-token--mention')).not.toBeNull());
    const token = input.querySelector<HTMLElement>('.kb-token--mention')!;
    expect(token).toHaveAccessibleName('Reference: Lecture 8 — entropy');
    await act(async () => { await services.library.getState().forgetMaterial('m1'); });
    expect(token).toHaveClass('is-gone');
    expect(token).toHaveAccessibleName('Reference: Lecture 8 — entropy (deleted)');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('“Lecture 8 — entropy” was deleted. Remove it from the message to send.')).toBeInTheDocument();
    expect(sentBody(fake.calls)).toBeUndefined();
  });

  it('each chat keeps its own unsent draft; a hand-off that opens New chat lands in its field (QA D2/D3)', async () => {
    const user = userEvent.setup();
    const w = chatWorld();
    const { services } = renderKb({ world: w });
    const input = await ready();
    const [a, b] = [w.chats[0]!.id, w.chats[1]!.id];
    act(() => services.chats.getState().open(a));
    await user.click(input);
    await user.keyboard('draft in A');
    act(() => services.chats.getState().open(b));
    expect(input).toHaveTextContent(/^$/);
    act(() => services.chats.getState().open(a));
    expect(input).toHaveTextContent('draft in A');
    // "Ask the agent about this": New chat opens and the text is handed over in the same tick.
    act(() => {
      services.chats.getState().open(null);
      services.composer.getState().push([{ kind: 'text', text: 'handed over' }], { focus: true });
    });
    await waitFor(() => expect(input).toHaveTextContent('handed over'));
    expect(input).not.toHaveTextContent('draft in A');
  });

  it('no agent: the reason is next to the field with the way to fix it (QA D6)', async () => {
    const user = userEvent.setup();
    const w = chatWorld();
    w.agents.default = 'hermes';
    const { services, fake } = renderKb({ world: w });
    const input = await ready();
    await user.click(input);
    await user.keyboard('Why?{Enter}');
    const error = await screen.findByText(/Hermes Agent can’t answer now: Hermes Agent isn’t installed\./);
    expect(input).toHaveTextContent('Why?');
    expect(fake.calls.some((c) => c.method === 'POST' && /\/messages$/.test(c.path))).toBe(false);
    await user.click(within(error).getByRole('button', { name: 'Install in Settings…' }));
    expect(services.ui.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'conn' });
  });

  it('[feature:chat.send] collects several references before inserting them into one sent message', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    const editor = await ready();
    await user.click(screen.getByRole('button', { name: 'Add files or reference' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add to the message' }));
    await user.click(await dialog.findByRole('option', { name: /^Entropy concept/ }));
    await user.click(dialog.getByRole('option', { name: /^Lecture 8 — entropy/ }));
    expect(dialog.getByText('2 selected')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Reference' }));
    expect(editor.querySelectorAll('.kb-token--mention')).toHaveLength(2);
    await user.click(editor);
    await user.keyboard('Compare{Enter}');
    await waitFor(() => expect(sentBody(fake.calls)).toMatchObject({ mentions: [
      { type: 'page', id: 'p-entropy' }, { type: 'material', id: 'm1' },
    ] }));
  });

  it('[feature:chat.send] lets a staged file be removed before Add and reference saves it', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    await ready();
    await user.click(screen.getByRole('button', { name: 'Add files or reference' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add to the message' }));
    await user.click(dialog.getByRole('tab', { name: 'New material' }));
    const choose = dialog.getByRole('button', { name: /Drop files here/ });
    await user.click(choose);
    await user.click(await dialog.findByRole('button', { name: 'Remove paper.pdf' }));
    expect(fake.calls.some((call) => call.path === '/kb/materials/file')).toBe(false);
    await user.click(choose);
    await user.click(dialog.getByRole('button', { name: 'Add and reference' }));
    expect(await screen.findByRole('list', { name: 'Draft attachments' })).toHaveTextContent('paper.pdf');
  });

  it('[feature:chat.send] "+" → File: saved to Materials (Inbox) at once and held; "In wiki" on from Settings, sent at send; the message carries its id', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    const input = await ready();
    await chooseMaterial(user);
    await addMaterial(user);
    const chips = await screen.findByRole('list', { name: 'Draft attachments' });
    expect(within(chips).getByText('paper.pdf')).toBeInTheDocument();
    // Held out of the wiki until the message is sent: the switch decides then (decision 15).
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/materials/file', body: { path: '/Users/me/Downloads/paper.pdf', folder_id: 'inbox', to_wiki: false } })));
    // Settings → Wiki add files automatically: that is the default, and it stays switchable.
    const inWiki = within(chips).getByRole('checkbox', { name: 'In wiki: paper.pdf' });
    expect(inWiki).toBeChecked();
    expect(inWiki).toBeEnabled();
    await user.click(input);
    await user.keyboard('Summarise it{Enter}');
    await waitFor(() => expect(sentBody(fake.calls)).toMatchObject({ attachments: [expect.stringMatching(/^m-new/)] }));
    await waitFor(() => expect(fake.calls.some((c) => /\/kb\/materials\/m-new\d+\/ingest/.test(c.path))).toBe(true));
    expect(screen.queryByRole('list', { name: 'Draft attachments' })).not.toBeInTheDocument();
  });

  it('"+" → File: the Materials lists show the new material at once (QA B7)', async () => {
    const user = userEvent.setup();
    const { services } = renderKb({ world: chatWorld() });
    await ready();
    const before = services.library.getState().materials.length;
    await chooseMaterial(user);
    await addMaterial(user);
    await waitFor(() => expect(services.library.getState().materials.some((m) => m.title === 'paper')).toBe(true));
    expect(services.library.getState().materials).toHaveLength(before + 1);
  });

  it('"+" → File with Settings adding files automatically: unticking "In wiki" keeps it out of the wiki', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    const input = await ready();
    await chooseMaterial(user);
    await addMaterial(user);
    const chips = await screen.findByRole('list', { name: 'Draft attachments' });
    await waitFor(() => expect(fake.calls.some((c) => c.path === '/kb/materials/file')).toBe(true));
    const inWiki = within(chips).getByRole('checkbox', { name: 'In wiki: paper.pdf' });
    await user.click(inWiki);
    expect(inWiki).not.toBeChecked();
    await user.click(input);
    await user.keyboard('Summarise it{Enter}');
    await waitFor(() => expect(sentBody(fake.calls)).toMatchObject({ attachments: [expect.stringMatching(/^m-new/)] }));
    expect(fake.calls.some((c) => /\/ingest$/.test(c.path))).toBe(false);
  });

  it('pastes a video locally and sends the selected label and timestamp', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    const input = await ready();
    await user.click(input);
    await user.keyboard('lecture');
    const range = document.createRange();
    range.selectNodeContents(input);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await user.paste('https://youtu.be/example?t=42');
    expect(within(input).getByRole('button', { name: 'Edit link: lecture' })).toHaveAttribute('data-platform', 'YouTube');
    expect(fake.calls.some((call) => call.path === '/kb/materials/link')).toBe(false);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(sentBody(fake.calls)).toMatchObject({ text: '[lecture](<https://youtu.be/example?t=42>)', attachments: [] }));
  });

  it('keeps prose, punctuation and separate destinations when a paste contains several links', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    const input = await ready();
    await user.click(input);
    await user.paste('Read https://example.org/notes, then https://vimeo.com/123#t=9.');
    expect(serialize(input)).toEqual({
      text: 'Read [notes](<https://example.org/notes>), then [Vimeo](<https://vimeo.com/123#t=9>).',
      mentions: [], quotes: [],
    });
  });

  it('dismisses a plus search at the caret without changing the original words', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    const input = await ready();
    await user.click(input);
    await user.keyboard('draft');
    await user.click(screen.getByRole('button', { name: 'Add files or reference' }));
    await screen.findByRole('listbox', { name: 'References' });
    await user.keyboard('{Escape}');
    expect(input.textContent).toBe('draft');
  });

  it('removes a draft link without losing its edited text', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    const input = await ready();
    await user.click(input);
    await user.paste('https://youtube.com/watch?v=example&t=42');
    await user.click(within(input).getByRole('button', { name: 'Edit link: YouTube' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit link' }));
    await user.clear(dialog.getByLabelText('Text'));
    await user.type(dialog.getByLabelText('Text'), 'Lecture');
    await user.clear(dialog.getByLabelText('Address'));
    await user.type(dialog.getByLabelText('Address'), 'javascript:alert(1)');
    expect(dialog.getByRole('button', { name: 'Apply' })).toBeDisabled();
    await user.click(dialog.getByRole('button', { name: 'Remove link' }));
    expect(serialize(input).text).toBe('Lecture');
  });

  it('the agent picker names the agent once when it has no model of its own (QA D13)', async () => {
    const w = chatWorld();
    w.agents.default = 'codex';
    Object.assign(w.agents.agents.find((a) => a.id === 'codex')!, { models: [], current_model: null });
    renderKb({ world: w });
    await ready();
    await waitFor(() => expect(screen.getByTestId('agent-picker')).toHaveAccessibleName('Agent and model: Codex'));
  });

  it('dictation: voice → text in the field through bridge.dictate; nothing is sent by itself', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    const input = await ready();
    await user.click(screen.getByRole('button', { name: 'Add files or reference' }));
    const add = within(await screen.findByRole('dialog', { name: 'Add to the message' }));
    await user.click(add.getByRole('button', { name: 'Dictate' }));
    expect(await screen.findByRole('button', { name: 'Stop dictation' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Listening')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stop dictation' }));
    await waitFor(() => expect(input).toHaveTextContent('and how does it relate to a decision tree'));
    expect(fake.bridge.dictate).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'ru');
    expect(sentBody(fake.calls)).toBeUndefined();
  });

  it('a dictation failure is shown in the backend’s words', async () => {
    const user = userEvent.setup();
    const state = chatWorld();
    state.dictation = { status: 503, detail: 'Speech recognition is not set up.' };
    renderKb({ world: state });
    await ready();
    await user.click(screen.getByRole('button', { name: 'Add files or reference' }));
    const add = within(await screen.findByRole('dialog', { name: 'Add to the message' }));
    await user.click(add.getByRole('button', { name: 'Dictate' }));
    await user.click(await screen.findByRole('button', { name: 'Stop dictation' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Dictation: Speech recognition is not set up.');
  });

  it('[feature:chat.focus] pins answer text, clears it, and sends a quick follow-up with the selected quote', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    await user.click(await screen.findByRole('button', { name: /Why is there a logarithm/ }));
    const body = await waitFor(() => {
      const text = document.querySelector('[data-quote-message="c1-a1"] p');
      if (!text) { throw new Error('Waiting for answer'); }
      return text;
    });
    const pin = async () => {
      const range = document.createRange();
      range.selectNodeContents(body);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      fireEvent.mouseUp(body);
      await user.click(await screen.findByRole('button', { name: 'Focus on this' }));
      return within(await screen.findByRole('group', { name: 'Asking about a selection' }));
    };
    await user.click((await pin()).getByRole('button', { name: 'Clear selection' }));
    expect(screen.queryByRole('group', { name: 'Asking about a selection' })).toBeNull();
    expect(sentBody(fake.calls)).toBeUndefined();
    await user.click((await pin()).getByRole('button', { name: 'Explain more' }));
    await waitFor(() => expect(sentBody(fake.calls)).toMatchObject({
      text: expect.stringContaining('Explain more'), quotes: [{ source: 'chat', id: 'c1', message_id: 'c1-a1' }],
    }));
  });

  it('a quote handed over from a selection becomes a token with its full text on hover and is sent as a quote', async () => {
    const user = userEvent.setup();
    const { fake, services } = renderKb({ world: chatWorld() });
    const input = await ready();
    act(() => {
      services.composer.getState().push([{ kind: 'quote', quote: { source: 'chat', id: 'c1', message_id: 'c1-a1', text: 'Cross-entropy is Shannon entropy applied to the model’s error' } }], { focus: true });
    });
    const token = await waitFor(() => {
      const t = input.querySelector('.kb-token--quote');
      if (!t) { throw new Error('no quote token yet'); }
      return t;
    });
    expect(token).toHaveTextContent('Cross-entropy is Shannon…');
    expect(token).toHaveAttribute('aria-label', 'AI answer (context, not a source): Cross-entropy is Shannon entropy applied to the model’s error');
    await user.click(input);
    await user.keyboard('why?{Enter}');
    await waitFor(() => expect(sentBody(fake.calls)).toMatchObject({
      quotes: [{ source: 'chat', id: 'c1', message_id: 'c1-a1', text: 'Cross-entropy is Shannon entropy applied to the model’s error' }],
    }));
  });
});

describe('Editor model', () => {
  it('serialises text and tokens in order; duplicates are one mention', () => {
    const root = document.createElement('div');
    document.body.append(root);
    root.append('Compare ');
    insertToken(root, { kind: 'mention', ref: { type: 'page', id: 'p1', title: 'Entropy' } });
    root.append('with ');
    window.getSelection()?.removeAllRanges();
    insertToken(root, { kind: 'mention', ref: { type: 'page', id: 'p1', title: 'Entropy' } });
    const v = serialize(root);
    expect(v.text).toBe('Compare Entropy with Entropy ');
    expect(v.mentions).toEqual([{ type: 'page', id: 'p1', title: 'Entropy' }]);
    root.remove();
  });

  it('a selection inside one quotable element is a quote; across two it is not', () => {
    const host = document.createElement('div');
    host.innerHTML = '<p id="a">first block text</p><p id="b">second block</p>';
    document.body.append(host);
    const a = host.querySelector<HTMLElement>('#a')!;
    const b = host.querySelector<HTMLElement>('#b')!;
    Object.entries(quoteAttrs({ source: 'page', id: 'p1', block_id: 'b1' })).forEach(([k, v]) => a.setAttribute(k, v));
    Object.entries(quoteAttrs({ source: 'page', id: 'p1', block_id: 'b2' })).forEach(([k, v]) => b.setAttribute(k, v));
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.setStart(a.firstChild!, 6);
    range.setEnd(a.firstChild!, 11);
    sel.removeAllRanges();
    sel.addRange(range);
    expect(readSelectionQuote(sel)).toEqual({ source: 'page', id: 'p1', block_id: 'b1', seg: null, message_id: null, text: 'block' });
    range.setEnd(b.firstChild!, 3);
    sel.removeAllRanges();
    sel.addRange(range);
    expect(readSelectionQuote(sel)).toBeNull();
    host.remove();
  });
});

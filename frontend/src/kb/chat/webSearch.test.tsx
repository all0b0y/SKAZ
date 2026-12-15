import { describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BbProductInteraction } from '../../api/bbCapabilities';
import type { KbChat, KbWebSearchPart } from '../../api/kb/types.gen';
import { chatMessage, serveFake } from '../test/fakeKb';
import type { FakeWorld } from '../test/fakeKb';
import { agent, ago, chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';
import type { AnyMessagePart } from '../api/permissions';
import { WebSearchNote, searchScopeNote } from './webSearch';

// W-2: an agent's own web search — the exact query is shown and held until Allow once / Allow in
// this chat / Deny; web links stay apart from the material citations, each with "Add to wiki".

const LINKS = [
  { title: 'Second law of thermodynamics — Wikipedia', url: 'https://en.wikipedia.org/wiki/Second_law', site: 'en.wikipedia.org' },
  { title: 'Paywalled article', url: 'https://news.example.com/signin/entropy', site: 'news.example.com' },
];

function webPart(id: string, extra: Partial<KbWebSearchPart> = {}): KbWebSearchPart {
  return {
    type: 'web_search', id, engine: 'claude_code', query: 'second law of thermodynamics history', allowed_domains: [], blocked_domains: [],
    status: 'pending', auto: false, reason: null, links: [], execution: null, ...extra,
  };
}

const chat = (id: string, title: string, minutes: number, parts: Array<AnyMessagePart>, streaming: boolean): KbChat => ({
  id, title, pinned: false, engine: 'claude_code', model: 'opus', effort: 'medium', created_at: ago(minutes + 5), updated_at: ago(minutes),
  last_preview: '', recording_material_id: null, folder_ids: [], state: streaming ? 'answering' : 'idle', unread: false, cursor: 0,
  messages: [
    chatMessage(`${id}-u1`, 1, 'user', ago(minutes + 1), [{ type: 'text', text: 'Who stated the second law?' }]),
    chatMessage(`${id}-a1`, 2, 'assistant', ago(minutes), parts, { state: streaming ? 'streaming' : 'done' }),
  ],
});

function webWorld(): FakeWorld {
  const w = chatWorld();
  w.chats.push(
    chat('c20', 'Second law — web', 1, [{ type: 'text', text: 'Let me look this up.' }, webPart('web-1')], true),
    // W-3b: a Hermes chat's query, searched by Claude Code's own search in a separate run.
    chat('c22', 'Hermes — web', 3, [webPart('web-5', { engine: 'hermes', searcher: 'claude_code', query: 'entropy definition' })], true),
    chat('c23', 'Codex — web', 4, [webPart('web-6', { engine: 'codex', searcher: 'codex', query: 'entropy definition' })], true),
    chat('c21', 'Clausius — searched', 2, [
      webPart('web-2', { status: 'allowed', execution: 'done', links: LINKS }),
      webPart('web-3', { status: 'allowed', execution: 'done', auto: true, query: 'Clausius 1850 paper' }),
      webPart('web-4', { status: 'denied', query: 'my lecture notes' }),
      { type: 'text', text: 'Clausius stated it in 1850.' },
    ], false),
  );
  w.webGrants = { c21: '2026-10-21T10:00:00Z' };
  for (const id of ['c20', 'c21', 'c22', 'c23']) { w.chatEvents[id] = []; }
  return w;
}

const side = () => screen.getByRole('region', { name: 'Chats' });
const centre = () => screen.getByRole('region', { name: 'Chat' });
async function openChat(name: RegExp) {
  const user = userEvent.setup();
  const view = renderKb({ world: webWorld() });
  await user.click(await within(side()).findByRole('button', { name }));
  return { user, ...view };
}
async function openTrace(user: ReturnType<typeof userEvent.setup>) {
  const trace = await within(centre()).findByRole('button', { name: /^Worked\b.*\bsteps?\b|^Writing the answer\b/u });
  expect(trace).toHaveAttribute('aria-expanded', 'false');
  await user.click(trace);
  return within(centre()).findByRole('list', { name: 'Work steps' });
}
const webCalls = (fake: { calls: Array<{ method: string; path: string; body?: unknown }> }) =>
  fake.calls.filter((c) => /web-search|materials\/web/.test(c.path)).map((c) => [c.method, c.path, c.body ?? null]);

describe('Fake backend: web search routes (W-2)', () => {
  it('decide once / in this chat / deny; a second decision is 409; the grant is read and revoked', () => {
    const w = webWorld();
    const post = (path: string, body: unknown) => serveFake(w, { method: 'POST', path, body });
    expect(post('/kb/web-searches/web-1/decide', { decision: 'allow_chat' })).toMatchObject({ ok: true, data: { id: 'web-1', status: 'allowed' } });
    expect(post('/kb/web-searches/web-1/decide', { decision: 'deny' })).toMatchObject({ ok: false, status: 409 });
    expect(serveFake(w, { method: 'GET', path: '/kb/chats/c20/web-search' })).toMatchObject({ ok: true, data: { allowed: true } });
    expect(serveFake(w, { method: 'DELETE', path: '/kb/chats/c20/web-search' })).toMatchObject({ ok: true, data: { allowed: false, granted_at: null } });
    expect(post('/kb/web-searches/nope/decide', { decision: 'allow' })).toMatchObject({ ok: false, status: 404 });
  });
});

describe('Web search card in the chat', () => {
  it('[feature:chat.permission] shows the exact query and what leaves SKAZ before anything is sent; Allow once sends only the decision', async () => {
    const { user, fake } = await openChat(/Second law — web/);
    const card = await within(centre()).findByRole('region', { name: 'Claude Code wants to search the web' });
    expect(card).toHaveTextContent('Needs your decision');
    expect(card).toHaveTextContent('Search the web?');
    expect(within(card).getByLabelText('Search query')).toHaveTextContent('second law of thermodynamics history');
    // Decision 8 (2026-10-21): Claude Code's search may rephrase the approved query up to 8 times
    // inside Anthropic's search model — the card says so, honestly and briefly.
    expect(card).toHaveTextContent('Claude may rephrase it for up to 8 searches; nothing else from the chat or your library is sent.');
    expect(card).not.toHaveTextContent('Only this query is sent');
    expect(card.querySelector('.perm__globe')).toBeInTheDocument();
    expect(card.querySelectorAll('.perm__dots i')).toHaveLength(26);
    expect(within(card).getByRole('button', { name: 'Deny' })).toHaveTextContent('DenyN');
    expect(within(card).getByRole('button', { name: 'Allow in this chat' })).toBeVisible();
    expect(within(card).getByRole('button', { name: 'Allow once' })).toHaveTextContent('Allow once↵');
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    expect(webCalls(fake)).toContainEqual(['POST', '/kb/web-searches/web-1/decide', { decision: 'allow' }]);
    const trace = await openTrace(user);
    expect(within(trace).getByRole('group', { name: 'Search approved: second law of thermodynamics history' })).toBeInTheDocument();
  });

  it('W-3b: a query of Codex, Hermes or OpenCode says whose own search runs it, in a separate run', async () => {
    const { user, fake } = await openChat(/Hermes — web/);
    const card = await within(centre()).findByRole('region', { name: 'Hermes wants to search the web' });
    expect(within(card).getByLabelText('Search query')).toHaveTextContent('entropy definition');
    expect(card).toHaveTextContent('Searched by Claude Code in a separate run that gets only this query.');
    expect(card).toHaveTextContent('Claude may rephrase it for up to 8 searches');
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    expect(webCalls(fake)).toContainEqual(['POST', '/kb/web-searches/web-5/decide', { decision: 'allow' }]);
  });

  it('W-3b: Codex searching its own chat\'s query says so too', async () => {
    await openChat(/Codex — web/);
    const card = await within(centre()).findByRole('region', { name: 'Codex wants to search the web' });
    expect(card).toHaveTextContent('Searched by Codex in a separate run that gets only this query.');
    expect(card).toHaveTextContent('Codex may rephrase it for its searches; nothing else from the chat or your library is sent.');
  });

  it('a Claude Code query (its own search) has no separate-run line', async () => {
    await openChat(/Second law — web/);
    const card = await within(centre()).findByRole('region', { name: 'Claude Code wants to search the web' });
    expect(card).not.toHaveTextContent('separate run');
  });

  it('Allow in this chat shows the header chip', async () => {
    const { user, fake } = await openChat(/Second law — web/);
    const card = await within(centre()).findByRole('region', { name: 'Claude Code wants to search the web' });
    await user.click(within(card).getByRole('button', { name: 'Allow in this chat' }));
    expect(webCalls(fake)).toContainEqual(['POST', '/kb/web-searches/web-1/decide', { decision: 'allow_chat' }]);
    expect(await within(centre()).findByRole('button', { name: /Web search allowed in this chat/ })).toBeInTheDocument();
  });

  it('[feature:chat.permission] a focused request accepts N to decline without sending the query', async () => {
    const { user, fake } = await openChat(/Second law — web/);
    const card = await within(centre()).findByRole('region', { name: 'Claude Code wants to search the web' });
    card.focus();
    await user.keyboard('n');
    expect(webCalls(fake)).toContainEqual(['POST', '/kb/web-searches/web-1/decide', { decision: 'deny' }]);
    expect(within(await openTrace(user)).getByText('Nothing was sent')).toBeVisible();
  });

  it('Deny says nothing was sent', async () => {
    const { user } = await openChat(/Second law — web/);
    const card = await within(centre()).findByRole('region', { name: 'Claude Code wants to search the web' });
    await user.click(within(card).getByRole('button', { name: 'Deny' }));
    const done = within(await openTrace(user)).getByRole('group', { name: 'Search denied: second law of thermodynamics history' });
    expect(done).toHaveTextContent('Nothing was sent');
  });

  it('web links stay apart from the sources, with their sites; searches without a question say so', async () => {
    const { user } = await openChat(/Clausius — searched/);
    const trace = await openTrace(user);
    const toggle = within(trace).getByRole('button', { name: /Searched the web · second law of thermodynamics history · 2 links/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(centre()).queryByRole('list', { name: 'From the web' })).not.toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const web = await within(centre()).findByRole('list', { name: 'From the web' });
    const rows = within(web).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    const link = within(rows[0]!).getByRole('link', { name: 'Second law of thermodynamics — Wikipedia' });
    expect(link).toHaveAttribute('href', 'https://en.wikipedia.org/wiki/Second_law');
    expect(link).toHaveAttribute('rel', 'noreferrer noopener');
    expect(rows[0]).toHaveTextContent('en.wikipedia.org');
    await user.click(toggle);
    expect(within(centre()).queryByRole('list', { name: 'From the web' })).not.toBeInTheDocument();
    expect(within(centre()).getByRole('group', { name: 'Searched the web · allowed in this chat: Clausius 1850 paper' })).toBeInTheDocument();
    expect(within(centre()).getByRole('group', { name: 'Search denied: my lecture notes' })).toBeInTheDocument();
    // Not a material citation: the sources row does not count web links.
    expect(within(centre()).queryByRole('button', { name: /source/i })).not.toBeInTheDocument();
  });

  it('long results show the first 5, then «Show N more»', async () => {
    const world = webWorld();
    const many = Array.from({ length: 14 }, (_, i) => ({ title: `Result ${i + 1}`, url: `https://site${i}.example/p`, site: `site${i}.example` }));
    const part = world.chats.find((c) => c.id === 'c21')?.messages[1]?.parts[0];
    if (part?.type !== 'web_search') { throw new Error('Missing web search fixture'); }
    part.links = many;
    const user = userEvent.setup();
    renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /Clausius — searched/ }));
    await openTrace(user);
    await user.click(await within(centre()).findByRole('button', { name: /14 links/ }));
    const web = within(centre()).getByRole('list', { name: 'From the web' });
    expect(within(web).getAllByRole('link')).toHaveLength(5);
    await user.click(within(centre()).getByRole('button', { name: 'Show 9 more' }));
    expect(within(web).getAllByRole('link')).toHaveLength(14);
  });

  it('Add to wiki saves the page through the materials route; a page SKAZ can’t fetch says why, with Retry', async () => {
    const { user, fake } = await openChat(/Clausius — searched/);
    await openTrace(user);
    await user.click(await within(centre()).findByRole('button', { name: /2 links/ }));
    const web = within(centre()).getByRole('list', { name: 'From the web' });
    const [first, second] = within(web).getAllByRole('listitem');
    await user.click(within(first!).getByRole('button', { name: 'Add to wiki' }));
    expect(webCalls(fake)).toContainEqual(['POST', '/kb/materials/web', { url: 'https://en.wikipedia.org/wiki/Second_law' }]);
    expect(await within(first!).findByRole('status')).toHaveTextContent('In library');
    await user.click(within(second!).getByRole('button', { name: 'Add to wiki' }));
    expect(await within(web).findByRole('alert')).toHaveTextContent('Save the page as PDF and import it.');
    expect(within(web).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('counts the web call once and shows a single search row in the work trace', async () => {
    const world = webWorld();
    const msg = world.chats.find((c) => c.id === 'c21')!.messages[1]!;
    const card = msg.parts[0];
    if (card?.type !== 'web_search') { throw new Error('Missing web search fixture'); }
    msg.parts = [{ type: 'tool', name: 'skaz_web_search', label: 'Used skaz_web_search' },
      { ...card, searcher: 'claude_code' }];
    const user = userEvent.setup();
    renderKb({ world });
    await user.click(await within(side()).findByRole('button', { name: /Clausius — searched/ }));
    const trace = await openTrace(user);
    expect(within(centre()).getByText('1 step', { exact: true })).toBeInTheDocument();
    expect(within(trace).getAllByRole('listitem')).toHaveLength(1);
    expect(within(trace).getByRole('button', { name: /2 links/ })).toBeInTheDocument();
  });

  it('the header chip shows the grant and revokes it', async () => {
    const { user, fake } = await openChat(/Clausius — searched/);
    const chip = await within(centre()).findByRole('button', { name: 'Web search allowed in this chat' });
    expect(chip).toHaveClass('wb53');
    expect(chip).toHaveTextContent('Web allowed');
    await user.click(chip);
    const pop = await screen.findByRole('dialog', { name: 'Web search in this chat' });
    expect(pop).toHaveClass('wb53w');
    expect(pop).toHaveTextContent('The agent searches without asking since');
    expect(pop).toHaveTextContent('Other chats and wiki jobs still ask.');
    await user.click(await screen.findByRole('button', { name: 'Stop allowing' }));
    expect(webCalls(fake)).toContainEqual(['DELETE', '/kb/chats/c21/web-search', null]);
    await waitFor(() => expect(within(centre()).queryByRole('button', { name: /Web search allowed in this chat/ })).not.toBeInTheDocument());
  });

  it('shows a BB grant in the header without a web_search message part and revokes it in the same chat', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    const thread = world.chats.find((item) => item.id === 'c1')!;
    let approval: BbProductInteraction & { kind: 'web_search' } = {
      kind: 'web_search', id: 'bb-search', title: 'Search the web', detail: 'entropy', status: 'pending',
      decisions: ['allow', 'allow_chat', 'deny'], effect: null, undoable: false, webSearch: { engine: 'codex', query: 'entropy' },
    };
    const { fake, services } = renderKb({ world, bridge: {
      bbChat: async (request) => request.op === 'list'
        ? { kind: 'list', chats: [thread], boundChatIds: [thread.id] }
        : { kind: 'snapshot', source: 'bb', archived: false, older: null, chat: thread },
      bbCapability: async (request) => {
        if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: [] }; }
        if (request.op === 'product.decide') {
          if (request.decision === 'allow_chat') { fake.world.webGrants = { [request.chatId]: new Date().toISOString() }; }
          approval = { ...approval, status: 'allowed', effect: 'applied', decisions: [] };
          return { kind: 'ok' };
        }
        return { kind: 'product', interactions: [approval] };
      },
    } });
    await act(async () => { services.chats.getState().open(thread.id); });
    const option = await within(centre()).findByRole('button', { name: 'Allow in this chat' });
    const name = 'Web search allowed in this chat';
    expect(within(centre()).queryByRole('button', { name })).toBeNull();
    await user.click(option);
    const grant = await within(centre()).findByRole('button', { name });
    expect(grant.closest('.ch-head .ch-meta')).not.toBeNull();
    await user.click(grant);
    await user.click(await screen.findByRole('button', { name: 'Stop allowing' }));
    expect(webCalls(fake)).toContainEqual(['DELETE', '/kb/chats/c1/web-search', null]);
    await waitFor(() => expect(within(centre()).queryByRole('button', { name })).toBeNull());
  });
});

describe('What the approval card says leaves SKAZ', () => {
  it('names the searcher\'s own refinement: Claude (up to 8 searches), Codex (its searches); others keep the exact-query line', () => {
    expect(searchScopeNote('claude_code')).toBe('Claude may rephrase it for up to 8 searches; nothing else from the chat or your library is sent.');
    expect(searchScopeNote('codex')).toBe('Codex may rephrase it for its searches; nothing else from the chat or your library is sent.');
    expect(searchScopeNote('hermes')).toBe('Only this query is sent — nothing else from the chat or your library.');
  });
});

describe('Web search on the agent card', () => {
  it('says when each query is asked, or why an agent has no web search', () => {
    const { rerender } = render(<WebSearchNote agent={agent('claude_code', 'Claude Code', 'ready', { web_search: { available: true, reason: null } })} />);
    expect(screen.getByRole('note')).toHaveTextContent('Web search: asks you before each query');
    const reason = 'Codex runs its web search on OpenAI’s side without asking SKAZ first.';
    rerender(<WebSearchNote agent={agent('codex', 'Codex', 'ready', { web_search: { available: false, reason } })} />);
    expect(screen.getByRole('note')).toHaveTextContent(`Web search: off. ${reason}`);
    rerender(<WebSearchNote agent={agent('hermes', 'Hermes Agent', 'ready')} />);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('W-3b: Codex, Hermes and OpenCode search with your approval through a connected searcher', () => {
    const { rerender } = render(<WebSearchNote agent={agent('hermes', 'Hermes Agent', 'ready', { web_search: { available: true, reason: null, through: 'codex' } })} />);
    expect(screen.getByRole('note')).toHaveTextContent(
      'Web search: with your approval — each query is shown to you first, then searched by Codex in a separate run that gets only the query.');
    rerender(<WebSearchNote agent={agent('opencode', 'OpenCode', 'ready', { web_search: { available: true, reason: null, through: 'claude_code' } })} />);
    expect(screen.getByRole('note')).toHaveTextContent('searched by Claude Code in a separate run');
    const reason = 'Web search needs Codex or Claude Code signed in in SKAZ.';
    rerender(<WebSearchNote agent={agent('codex', 'Codex', 'ready', { web_search: { available: false, reason, through: null } })} />);
    expect(screen.getByRole('note')).toHaveTextContent(`Web search: off. ${reason}`);
  });
});

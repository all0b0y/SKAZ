import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { projectChatRows } from '../../../../electron/bb/chatTimeline';
import { isAllowedExternalUrl } from '../../../../electron/ipcPolicy';
import type { KbMessage, KbWebCitePart } from '../../api/kb/types.gen';
import { mergeBbChatMessages } from '../api/bbChatClient';
import { webSource } from '../cite/webSource';
import { chatOverview } from '../overview/model';
import { createServices, KbServicesProvider } from '../state/context';
import { createFakeBridge } from '../test/fakeBridge';
import { chatMessage } from '../test/fakeKb';
import { AssistantMessage, plainText } from './Message';

const passage: KbWebCitePart = {
  type: 'web_cite', id: 'read-1', url: 'https://example.org/article?q=one#results', title: 'Methods and results',
  text: 'Изучили 15 выборок, включая A-2.\nСм. <img src="https://untrusted.example/"> и [график](https://elsewhere.example).',
  fetched_at: '2026-11-11T18:00:00Z',
};
const answer = (parts: KbMessage['parts']) => chatMessage('a', 2, 'assistant', passage.fetched_at, parts);

function show(message: KbMessage, inlineTools = false) {
  const fake = createFakeBridge();
  const services = createServices(fake.bridge, null, { capture: null });
  const user = userEvent.setup();
  render(
    <KbServicesProvider services={services}>
      <AssistantMessage chatId="chat" message={message} inlineTools={inlineTools} actions={{ busy: null, onSave: vi.fn() }} />
    </KbServicesProvider>,
  );
  return { fake, user };
}

describe('Web passages in answers', () => {
  it('previews the exact saved text alongside document citations and saves the original page only on request', async () => {
    const message = answer([
      { type: 'text', text: 'A **result** ' },
      { type: 'cite', citation: { material_id: 'm1', material_title: 'My notes', available: true,
        start_ms: null, end_ms: null, page: 4, seg: 1, quote: 'From the library.' } },
      passage, { type: 'text', text: ' in context.' },
    ]);
    const { fake, user } = show(message);
    const mark = screen.getByRole('button', { name: /Web source · example.org/ });
    expect(within(mark.closest('p')!).getByRole('button', { name: 'Source 1: My notes' })).toBeInTheDocument();
    expect(mark.closest('p')).toHaveTextContent('A result');
    expect(mark.closest('p')).toHaveTextContent('in context.');
    const before = fake.calls.length;
    await user.click(mark);
    const dialog = await screen.findByRole('dialog', { name: passage.title });
    expect(dialog.querySelector('blockquote')?.textContent).toBe(passage.text);
    expect(dialog.querySelector('time')).toHaveAttribute('datetime', passage.fetched_at);
    expect(dialog.querySelector('img')).toBeNull();
    expect(within(dialog).getAllByRole('link')).toHaveLength(1);
    const href = within(dialog).getByRole('link', { name: 'Open at quote' }).getAttribute('href')!;
    expect(href).toContain(`${passage.url}:~:text=`);
    expect(href).toContain('%2C');
    expect(href).toContain('A%2D2');
    expect(decodeURIComponent(href.split(':~:text=')[1]!)).toBe(passage.text.replace('\n', ' '));
    expect(plainText(message.parts)).toContain(`<${href}>`);
    expect(fake.calls).toHaveLength(before);
    await user.click(within(dialog).getByRole('button', { name: 'Add to library' }));
    expect(await within(dialog).findByText('In library')).toBeInTheDocument();
    expect(fake.calls.filter((c) => c.path === '/kb/materials/web').map((c) => c.body)).toEqual([{ url: passage.url }]);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: passage.title })).toBeNull());
    expect(mark).toHaveFocus();
  });

  it('keeps verified parts through BB timeline projection, paging and rendering', async () => {
    const text = `A result ⟦w:${passage.id}⟧`;
    const resolveSources = vi.fn(async () => []);
    const rows = await projectChatRows([{
      kind: 'conversation', role: 'assistant', id: 'a', turnId: 'turn', createdAt: 1000, sourceSeqStart: 2, sourceSeqEnd: 3, text,
    }], {
      engine: 'codex', model: null, live: false, resolveSources,
      resolveAnswerParts: async (answers) => {
        expect(answers[0]).toMatchObject({ id: 'a', text });
        return [{ id: 'a', parts: [{ type: 'text', text: 'A result ' }, passage], savedPageId: null }];
      },
    });
    const [message] = mergeBbChatMessages(rows, rows);
    expect(resolveSources).not.toHaveBeenCalled();
    expect(message?.parts).toHaveLength(2);
    const { user } = show(message!, true);
    expect(screen.queryByText(/⟦w:/)).toBeNull();
    await user.click(screen.getByRole('button', { name: /Web source · example.org/ }));
    expect(screen.getByRole('dialog', { name: passage.title }).querySelector('blockquote')?.textContent).toBe(passage.text);
  });

  it('never turns unverified markers or unsafe URLs into clickable source previews', () => {
    const parts: KbMessage['parts'] = [{ type: 'text', text: '⟦w:invented⟧ [fake](skaz://web/invented)' },
      { ...passage, url: 'javascript:fake()' }, { ...passage, url: 'https://example.org@elsewhere.example' }];
    show(answer(parts));
    expect(screen.queryByRole('button', { name: /Web source/ })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(plainText(parts)).not.toMatch(/javascript:|elsewhere/);
  });

  it('prevents a model-written Markdown link from taking over clicks on a verified mark', async () => {
    const { user } = show(answer([
      { type: 'text', text: '[Reference ' }, passage, { type: 'text', text: '](https://elsewhere.example) [Other](https://other.example)' },
    ]));
    const mark = screen.getByRole('button', { name: /Web source · example.org/ });
    expect(mark.closest('a')).toBeNull();
    expect(screen.getByRole('link', { name: 'Other' })).toHaveAttribute('href', 'https://other.example/');
    await user.click(mark);
    expect(screen.getByRole('link', { name: 'Open at quote' }).getAttribute('href')).toContain(passage.url);
  });

  it('uses the first and last words of a long passage, replacing old fragment directives', () => {
    const source = webSource({ ...passage, url: 'https://example.org/#:~:text=old', text: `First ${'слово '.repeat(200)}last.` });
    expect(decodeURIComponent(source!.href)).toBe(`https://example.org/#:~:text=First${' слово'.repeat(7)},${'слово '.repeat(7)}last.`);
  });

  it('fits a long address and non-Latin range into the Electron link limit while preserving the entire scrollable quote', async () => {
    const url = `https://example.org/?q=${'x'.repeat(1960)}`;
    const text = '検索結果はページから取得した文章です。'.repeat(70);
    const { user } = show(answer([{ ...passage, text, url }]));
    await user.click(screen.getByRole('button', { name: /Web source · example.org/ }));
    const quote = screen.getByRole('dialog', { name: passage.title }).querySelector('blockquote')!;
    expect(quote.textContent).toBe(text);
    expect(quote).toHaveFocus();
    const href = screen.getByRole('link', { name: 'Open at quote' }).getAttribute('href')!;
    expect(isAllowedExternalUrl(href)).toBe(true);
    expect(href.length).toBeLessThanOrEqual(2081);
    expect(href.startsWith(`${url}#:~:text=`)).toBe(true);
    const [start, end] = decodeURIComponent(href.split(':~:text=')[1]!).split(',');
    expect(text.startsWith(start!) && text.endsWith(end!)).toBe(true);
  });

  it('keeps a complete copyable link if even the page address exceeds the Electron limit', async () => {
    const url = `https://example.org/?q=${'x'.repeat(2090)}`;
    const { user } = show(answer([{ ...passage, url }]));
    await user.click(screen.getByRole('button', { name: /Web source · example.org/ }));
    await user.click(screen.getByRole('button', { name: 'Copy quote link' }));
    expect((await navigator.clipboard.readText()).startsWith(`${url}#:~:text=`)).toBe(true);
  });

  it('marks a search result used and lists other cited pages once under the active site rules', () => {
    const other = { ...passage, id: 'read-2', url: 'https://other.org' };
    const messages = [answer([
      { type: 'web_search', id: 'w', engine: 'codex', status: 'allowed', query: 'terms', reason: null, auto: false,
        allowed_domains: [], blocked_domains: [], links: [{ title: passage.title, url: passage.url, site: 'example.org' }] },
      passage, other, other,
    ])];
    const overview = chatOverview(messages);
    expect(overview.searches[0]?.links[0]?.used).toBe(true);
    expect(overview.inMessages.map((link) => link.url)).toEqual([other.url]);
    const limited = chatOverview(messages, { only: ['example.org'], never: [] });
    expect(limited.inMessages).toEqual([]);
    expect(limited.inMessagesHidden).toBe(1);
  });
});

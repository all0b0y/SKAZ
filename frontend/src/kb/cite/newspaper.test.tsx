import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { chatWorld, docWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

it('opens an answer’s numbered sources, follows the primary passage and returns to the same citation', async () => {
  const user = userEvent.setup();
  const world = chatWorld();
  const first = world.materials.find(m => m.id === 'm5')!.fragments[2]!;
  const cited = world.chats.find(chat => chat.id === 'c1')!.messages.flatMap(message => message.parts)
    .find(part => part.type === 'cite' && part.citation.material_id === 'm5');
  if (cited?.type !== 'cite') { throw new Error('Missing fixture citation'); }
  cited.citation.quote = first.text;
  const { fake } = renderKb({ world });
  await user.click(await screen.findByRole('button', { name: /Why is there a logarithm/ }));
  const answer = await screen.findByRole('article', { name: 'Answer' });
  const number = within(answer).getAllByRole('button', { name: 'Source 1: Lecture 5' })[0]!;
  await user.click(number);
  const paper = await screen.findByRole('article', { name: 'Sources · this answer' });
  const links = within(paper).getAllByRole('link', { name: /^Source [0-9]+:/ });
  expect(links).toHaveLength(3);
  expect(links[0]).toHaveAccessibleName('Source 1: Lecture 5, 44:00');
  await waitFor(() => expect(links[0]).toHaveFocus());
  await user.keyboard('{Enter}');
  const panel = within(await screen.findByRole('complementary', { name: 'Document' }));
  const marked = await panel.findByText(first.text, { selector: 'mark' });
  expect(marked).toHaveFocus();
  expect(panel.queryByRole('img')).toBeNull();
  expect(panel.getByRole('button', { name: 'Open full material' })).toBeVisible();
  expect(fake.calls.some(c => c.method === 'GET' && c.path === '/kb/materials/m5')).toBe(false);
  expect(fake.calls.some(c => c.method === 'POST' && /ingest|summar/.test(c.path))).toBe(false);
  await user.click(panel.getByRole('button', { name: 'Back' }));
  const restored = await screen.findByRole('article', { name: 'Sources · this answer' });
  await waitFor(() => expect(within(restored).getByRole('link', { name: 'Source 1: Lecture 5, 44:00' })).toHaveFocus());
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('article', { name: 'Sources · this answer' })).toBeNull());
  expect(number).toHaveFocus();
});

it('toggles the same sources page from the answer footer in first-citation order', async () => {
  const user = userEvent.setup();
  renderKb({ world: chatWorld() });
  await user.click(await screen.findByRole('button', { name: /Why is there a logarithm/ }));
  const answer = within(await screen.findByRole('article', { name: 'Answer' }));
  const toggle = answer.getByRole('button', { name: 'Sources · 3' });
  await user.click(toggle);
  const paper = within(await screen.findByRole('article', { name: 'Sources · this answer' }));
  expect(paper.getAllByRole('link', { name: /^Source [0-9]+:/ }).map(link => link.getAttribute('aria-label')))
    .toEqual(['Source 1: Lecture 5, 44:00', expect.stringContaining('Source 2:'), expect.stringContaining('Source 3:')]);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await user.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('article', { name: 'Sources · this answer' })).toBeNull();
});

it('shows only this concept’s numbered sources and its actual graph neighbours', async () => {
  const user = userEvent.setup();
  const world = docWorld();
  const { fake, services } = renderKb({ world });
  act(() => services.ui.getState().openDocument({ type: 'page', id: 'p-entropy' }));
  const article = await screen.findByRole('article', { name: 'Wiki page: Entropy' });
  const connections = await within(article).findByRole('region', { name: 'Connections' });
  const neighbors = new Set(world.graph.edges.flatMap(edge => edge.source === 'p-entropy' ? [edge.target] : edge.target === 'p-entropy' ? [edge.source] : []));
  expect(within(connections).getAllByRole('listitem')).toHaveLength(Math.min(6, neighbors.size));
  const sources = within(article).getByRole('region', { name: 'Sources' });
  const first = within(sources).getAllByRole('link', { name: /^Source 1:/ })[0]!;
  expect(first).toHaveTextContent('Lecture 8');
  await user.click(first);
  const passage = await screen.findByRole('article', { name: /Lecture 8/ });
  expect(within(passage).getByRole('region', { name: 'Transcript' })).toBeVisible();
  expect(fake.calls.some(c => c.method === 'POST' && /ingest|summar/.test(c.path))).toBe(false);
});

it('takes each occurrence to its own passage and exposes every grouped passage as a separate keyboard action', async () => {
  const user = userEvent.setup();
  const world = chatWorld();
  const answer = world.chats.find(chat => chat.id === 'c1')!.messages.find(m => m.role === 'assistant')!;
  const sample = answer.parts.find(part => part.type === 'cite');
  if (sample?.type !== 'cite') { throw new Error('Missing fixture citation'); }
  const fragments = world.materials.find(m => m.id === 'm5')!.fragments;
  const cite = (i: number) => {
    const f = fragments[i]!;
    return { type: 'cite' as const, citation: { ...sample.citation, seg: f.seg, start_ms: f.start_ms, quote: f.text } };
  };
  answer.parts = [{ type: 'text', text: 'First claim ' }, cite(0), { type: 'text', text: '. Later claim ' }, cite(2), cite(1)];
  renderKb({ world });
  await user.click(await screen.findByRole('button', { name: /Why is there a logarithm/ }));
  const numbers = within(await screen.findByRole('article', { name: 'Answer' })).getAllByRole('button', { name: 'Source 1: Lecture 5' });
  expect(numbers).toHaveLength(2);
  for (let i = 0; i < 80 && document.activeElement !== numbers[0]; i++) { await user.tab(); }
  expect(numbers[0]).toHaveFocus();
  await waitFor(() => expect(screen.getByRole('dialog', { name: 'Lecture 5' })).toBeVisible());
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('link', { name: 'Source 1: Lecture 5, 43:20' })).toHaveFocus();
  expect(screen.queryByRole('dialog', { name: 'Lecture 5' })).toBeNull();
  await user.keyboard('{Enter}');
  expect(await screen.findByText(fragments[0]!.text, { selector: 'mark' })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(numbers[0]).toHaveFocus();
  await user.tab();
  expect(numbers[1]).toHaveFocus();
  await user.keyboard('{Enter}');
  const primary = await screen.findByRole('link', { name: 'Source 1: Lecture 5, 44:00' });
  expect(primary).toHaveFocus();
  await user.tab();
  const sibling = screen.getByRole('link', { name: 'Open at quote, 43:40' });
  expect(sibling).toHaveFocus();
  expect(primary).not.toContainElement(sibling);
  await user.keyboard('{Enter}');
  expect(await screen.findByText(fragments[1]!.text, { selector: 'mark' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Close document' }));
  expect(numbers[1]).toHaveFocus();
  await user.keyboard('{Enter}{Enter}');
  expect(await screen.findByText(fragments[2]!.text, { selector: 'mark' })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(numbers[1]).toHaveFocus();
});

it('opens each saved PDF page at its cited fragment using only the local page display', async () => {
  const world = chatWorld();
  const pdf = world.materials.find(m => m.id === 'm2')!;
  pdf.origin = { type: 'file', url: null, file_name: 'textbook.pdf', display_format: 'document' };
  const last = pdf.fragments.at(-1)!;
  const previous = pdf.fragments.at(-2)!;
  const { fake, services } = renderKb({ world });
  const reply = fake.requestMock.getMockImplementation()!;
  fake.requestMock.mockImplementation(request => {
    if (request.path !== '/kb/materials/m2/display') { return reply(request); }
    return Promise.resolve({ ok: true, status: 200, data: { format: 'document', page_count: 31,
      content: '<section data-page="' + request.query?.page + '"><details><p>' +
        (request.query?.page === 31 ? last.text : previous.text) + '</p></details></section>' } });
  });
  act(() => services.ui.getState().openDocument({ type: 'material', id: pdf.id, seg: last.seg, quote: last.text }));
  const paper = within(await screen.findByRole('article', { name: pdf.title }));
  const firstPage = await paper.findByRole('region', { name: 'Page 31' });
  expect(paper.getByText('Page 31 of 31')).toBeVisible();
  expect(within(firstPage).getByText(last.text, { selector: 'mark' })).toBeVisible();
  const fragments = within(paper.getByRole('region', { name: 'Fragments' }));
  const links = fragments.getAllByRole('link', { name: 'Open page 30' });
  await userEvent.click(links.at(-1)!);
  expect(await screen.findByRole('region', { name: 'Page 30' })).toBeVisible();
  expect(within(await screen.findByRole('region', { name: 'Fragments' })).getByText(previous.text, { selector: 'mark' })).toHaveFocus();
  expect(fake.requestMock.mock.calls.map(([c]) => c).filter(c => c.path === '/kb/materials/m2/display').map(c => c.query?.page)).toEqual([31, 30]);
});

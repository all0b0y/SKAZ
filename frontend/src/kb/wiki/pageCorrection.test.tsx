import { act, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { KbWikiFixPart } from '../../api/kb/types.gen';
import { openAnswer } from '../chat/select/testing';

const proposal: KbWikiFixPart = {
  type: 'wiki_fix', id: 'wiki-change', page: { id: 'p-entropy', kind: 'concept', title: 'Entropy' },
  block_id: 'b1', before: 'A measure of the disorder of a system.',
  after: 'Entropy scales with the logarithm of the number of microstates.',
  available: true, status: 'proposed', reason: 'This matches the formula in Lecture 8.',
};

async function review() {
  const r = await openAnswer([{ ...proposal }]);
  act(() => r.services.ui.getState().openDocument({ type: 'page', id: proposal.page.id }));
  const doc = within(await screen.findByRole('complementary', { name: 'Document' }));
  const toggle = await doc.findByRole('button', { name: /A correction is ready/ });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await r.user.click(toggle);
  expect(doc.getByText(proposal.after).tagName).toBe('INS');
  expect(r.fake.calls.filter((c) => c.path.endsWith('/apply'))).toHaveLength(0);
  return { ...r, doc, toggle };
}

it('[feature:wiki.fix] accepts a checked correction, then reads the updated paragraph with its sources', async () => {
  const { user, doc, fake } = await review();
  await user.click(doc.getByRole('button', { name: 'Use this sentence' }));
  expect(await doc.findByText('Edited by you')).toBeVisible();
  expect(doc.getAllByText(proposal.after).some((el) => el.closest('.kb-block__body'))).toBe(true);
  expect(fake.calls.filter((c) => c.path.endsWith('/wiki-fixes/wiki-change/apply'))).toHaveLength(1);
  expect(fake.world.pages.find((p) => p.id === proposal.page.id)?.blocks[0]?.citations).toHaveLength(1);
});

it('[feature:wiki.fix] hiding and dismissing leave the original page alone', async () => {
  const { user, doc, fake, toggle, services } = await review();
  await user.click(toggle);
  expect(doc.queryByText(proposal.after)).toBeNull();
  await user.click(toggle);
  await user.click(doc.getByRole('button', { name: 'Keep mine' }));
  await waitFor(() => expect(toggle).not.toBeInTheDocument());
  expect(services.chats.getState().dismissedFixes.has(proposal.id)).toBe(true);
  expect(fake.calls.filter((c) => c.path.endsWith('/apply'))).toHaveLength(0);
  expect(fake.world.pages.find((p) => p.id === proposal.page.id)?.blocks[0]?.text).toBe(proposal.before);
});

import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import type { KbChatExport } from '../../api/kb/types.gen';
import { chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

async function exportBothWays(format: KbChatExport['format'], label: RegExp, suffix: string) {
  const user = userEvent.setup();
  const { fake, services } = renderKb({ world: chatWorld() });
  act(() => services.chats.getState().open('c1'));
  const more = await screen.findByRole('button', { name: /More for “Why is there/ });
  const choose = async (action: 'Copy' | 'Download') => {
    await user.click(more);
    await user.click(await screen.findByRole('menuitem', { name: 'Export' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Export chat' }));
    expect(dialog.getByRole('radio', { name: /Markdown/ })).toBeChecked();
    await user.click(dialog.getByRole('radio', { name: label }));
    await user.click(dialog.getByRole('button', { name: action }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Export chat' })).not.toBeInTheDocument());
  };
  await choose('Copy');
  const content = await navigator.clipboard.readText();
  expect(fake.bridge.saveTextFile).not.toHaveBeenCalled();
  await choose('Download');
  expect(fake.bridge.saveTextFile).toHaveBeenCalledExactlyOnceWith({
    suggested_name: 'Why is there a logarithm in the loss' + suffix, text: content,
  });
  expect(fake.calls.filter((call) => call.path === '/kb/chats/c1/export').map((call) => call.query)).toEqual([
    { format }, { format },
  ]);
  return content;
}

it('[feature:chat.export] copies and downloads Markdown with linked citations and a sources section', async () => {
  const markdown = await exportBothWays('markdown', /Markdown/, '.md');
  expect(markdown).toContain('## You');
  expect(markdown).toContain('**Shannon entropy**');
  expect(markdown).toContain('[Lecture 5](Materials/');
  expect(markdown).toContain('## Sources\n\n- [Entropy](Wiki/');
});

it('[feature:chat.export] copies and downloads just the text and speakers', async () => {
  const text = await exportBothWays('text', /Plain text/, '.txt');
  expect(text).toContain('You: Why is there a logarithm');
  expect(text).toContain('Assistant: Cross-entropy is Shannon entropy');
  expect(text).not.toMatch(/[*#]|Lecture 5|Wiki\/|Sources/u);
});

it('[feature:chat.export] copies and downloads only cited lines as linked quotes', async () => {
  const quotes = await exportBothWays('quotes', /Quotes only/, ' - Quotes.md');
  expect(quotes).toMatch(/^> Cross-entropy is/u);
  expect(quotes).toMatch(/\[Entropy\]\(Wiki\/.+\[Lecture 5\]\(Materials\//u);
  expect(quotes).not.toMatch(/Why is there|Sources/u);
});

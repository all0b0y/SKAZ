import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { BbNativeInteraction } from '../../api/bbCapabilities';
import { AgentDecision } from './AgentDecision';

const request: Extract<BbNativeInteraction, { kind: 'approval' }> = {
  id: 'op-a', messageId: null, itemId: null, kind: 'approval', subject: 'file_change',
  detail: 'Context\r\n-old\r\n+new', reason: 'Save the changes', decisions: ['allow_once', 'deny'],
};

it('shows diff lines only for a file change with real markers, with no inferred file name', () => {
  const { rerender } = render(<AgentDecision part={request} blocked={false} decide={vi.fn()} />);
  const card = screen.getByRole('group', { name: 'Change a file?' });
  expect(card.querySelector('.ap53__ln[data-m=ctx] span')).toHaveTextContent('Context');
  expect(card.querySelector('.ap53__ln[data-m=del] del')).toHaveTextContent('old');
  expect(card.querySelector('.ap53__ln[data-m=add] ins')).toHaveTextContent('new');
  expect(card.querySelector('.ap53__file')).toBeNull();
  rerender(<AgentDecision part={{ ...request, note: 'notes/review.md' }} blocked={false} decide={vi.fn()} />);
  expect(within(card).getByRole('group', { name: 'Change to notes/review.md' }).firstElementChild).toHaveClass('ap53__file');
  expect(card.querySelector('.perm__note')).toBeNull();
  rerender(<AgentDecision part={{ ...request, detail: 'notes/review.md' }} blocked={false} decide={vi.fn()} />);
  expect(card.querySelector('.ap53__diff')).toBeNull();
  expect(card.querySelector('.mono')).toHaveTextContent('notes/review.md');
});

it('presents numbered plan steps and accepts only unmodified card shortcuts', () => {
  const decide = vi.fn();
  render(<AgentDecision part={{ ...request, subject: 'plan', detail: '1. Count\n\n2. Check' }} blocked={false} decide={decide} />);
  const card = screen.getByRole('group', { name: 'Approve the plan?' });
  const buttons = within(card).getByRole('group', { name: 'Decision' });
  const deny = within(buttons).getByRole('button', { name: 'Keep planning' });
  expect(within(buttons).getByRole('button', { name: 'Start' })).toHaveAttribute('aria-keyshortcuts', 'Enter');
  expect(within(card).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Count', 'Check']);
  fireEvent.keyDown(deny, { key: 'Enter' });
  fireEvent.keyDown(card, { key: 'Enter', repeat: true });
  fireEvent.keyDown(card, { key: 'n', ctrlKey: true });
  expect(decide).not.toHaveBeenCalled();
  fireEvent.keyDown(card, { key: 'Enter' });
  expect(decide).toHaveBeenCalledWith('allow_once');
  fireEvent.keyDown(card, { key: 'N' });
  expect(decide).toHaveBeenLastCalledWith('deny');
});

it('does not offer missing privileges, reasons or details', () => {
  const decide = vi.fn();
  const part = { ...request, decisions: ['deny'] as const, reason: null, detail: null };
  const { rerender } = render(<AgentDecision part={{ ...part, subject: 'permission_grant' }} blocked={false} decide={decide} />);
  const card = screen.getByRole('group', { name: 'Give access?' });
  expect(within(card).getAllByRole('button')).toHaveLength(1);
  expect(card.querySelector('.perm__why, .perm__query, .perm__note')).toBeNull();
  fireEvent.keyDown(card, { key: 'Enter' });
  rerender(<AgentDecision part={{ ...part, subject: 'tool_use', detail: 'Zotero · add_items', note: '3 items' }}
    blocked decide={decide} />);
  const tool = screen.getByRole('group', { name: 'Use a tool?' });
  expect(tool.querySelector('.mono')).toHaveTextContent('Zotero · add_items');
  expect(tool.querySelector('.perm__note')).toHaveTextContent('3 items');
  fireEvent.keyDown(tool, { key: 'n' });
  expect(decide).not.toHaveBeenCalled();
});

it('offers a lasting chat decision only when supplied and never uses it as a card shortcut', () => {
  const decide = vi.fn();
  const part = { ...request, subject: 'tool_use' as const, detail: 'Search', reason: null };
  const { rerender } = render(<AgentDecision part={part} blocked={false} decide={decide} />);
  const name = 'Always allow in this chat';
  expect(screen.queryByRole('button', { name })).toBeNull();
  rerender(<AgentDecision part={{ ...part, decisions: ['allow_chat', 'deny'] }} blocked={false} decide={decide} />);
  const grant = screen.getByRole('button', { name });
  expect(grant).not.toHaveAttribute('aria-keyshortcuts');
  fireEvent.keyDown(screen.getByRole('group', { name: 'Use a tool?' }), { key: 'Enter' });
  expect(decide).not.toHaveBeenCalled();
  fireEvent.click(grant);
  expect(decide).toHaveBeenCalledExactlyOnceWith('allow_chat');
});

it('translates the offered chat scope and keeps the one-time option separate', () => {
  const lang = document.documentElement.lang;
  document.documentElement.lang = 'ru-RU';
  try {
    const decide = vi.fn();
    render(<AgentDecision part={{ ...request, subject:'tool_use', detail:'Search', decisions:['allow_chat','allow_once','deny'] }}
      blocked={false} decide={decide}/>);
    expect(screen.getByRole('button', { name: 'Разрешить всегда в этом чате' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Разрешить один раз' }));
    expect(decide).toHaveBeenCalledExactlyOnceWith('allow_once');
  } finally { document.documentElement.lang = lang; }
});

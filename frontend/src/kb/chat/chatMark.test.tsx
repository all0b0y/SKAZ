import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { KbChatSummary } from '../../api/kb/types.gen';
import { ChatRowButton, FINISH_MS, chatMarkKind } from './ChatMark';

function ChatMark({ chat, current }: { chat: KbChatSummary; current: boolean }) {
  return <ChatRowButton chat={chat} current={current} icon={<span>Ordinary icon</span>} onOpen={vi.fn()} />;
}

const base: KbChatSummary = {
  id: 'c', title: 'A chat', pinned: false, engine: 'codex', model: null, effort: null,
  created_at: '2026-10-27T10:00:00Z', updated_at: '2026-10-27T10:00:00Z', last_preview: '',
  recording_material_id: null, folder_ids: [], state: 'idle', unread: false,
};
const answering: KbChatSummary = { ...base, state: 'answering' };
const ready: KbChatSummary = { ...base, state: 'idle', unread: true };
const mark = () => document.querySelector<HTMLElement>('[data-st53]');

afterEach(() => {
  vi.useRealTimers();
  delete document.documentElement.dataset.motion;
});

describe('chat mark state (decision 26)', () => {
  it('waiting keeps priority; the open chat shows nothing; then answering, finishing, new, none', () => {
    expect(chatMarkKind({ ...answering, waiting_for_user: true }, true, false)).toBe('waiting');
    expect(chatMarkKind({ ...ready, waiting_for_user: true }, false, true)).toBe('waiting');
    expect(chatMarkKind(answering, true, false)).toBe('none');
    expect(chatMarkKind(ready, true, true)).toBe('none');
    expect(chatMarkKind(answering, false, false)).toBe('answering');
    expect(chatMarkKind(ready, false, true)).toBe('finishing');
    expect(chatMarkKind(ready, false, false)).toBe('new');
    expect(chatMarkKind(base, false, false)).toBe('none');
  });

  it('work and waiting replace the icon and announce their state even without animation', () => {
    const { rerender } = render(<ChatMark chat={answering} current={false} />);
    const row = screen.getByRole('button', { name: 'A chat Working' });
    expect(row.querySelector('.sl53i[data-k="pulse"]')).toHaveAttribute('aria-hidden', 'true');
    expect(row.querySelector('canvas')).toBeNull();
    expect(screen.queryByText('Ordinary icon')).toBeNull();
    rerender(<ChatMark chat={answering} current />);
    expect(screen.getByText('Ordinary icon')).toBeInTheDocument();
    rerender(<ChatMark chat={{ ...answering, waiting_for_user: true }} current />);
    expect(row.querySelector('.sl53i[data-k="wait"] i')).toBeInTheDocument();
    expect(screen.getByText('Waiting for you')).toHaveClass('sr53');
    expect(screen.queryByText('Ordinary icon')).toBeNull();
  });

  it('the message icon with an ink dot stays from finish through unread', () => {
    vi.useFakeTimers();
    const { rerender } = render(<ChatMark chat={answering} current={false} />);
    rerender(<ChatMark chat={ready} current={false} />);
    expect(mark()).toHaveAttribute('data-st53', 'finishing');
    expect(mark()?.querySelector('.sl53i[data-k="new"] svg + b')).toBeInTheDocument();
    expect(screen.getByText('Done')).toHaveClass('sr53');
    act(() => { vi.advanceTimersByTime(FINISH_MS); });
    expect(mark()?.querySelector('use')).toHaveAttribute('href', '#i-message-circle');
    expect(screen.getByText('New answer')).toHaveClass('sr53');
    expect(mark()).toHaveAttribute('data-st53', 'new');
    // Another render does not play it again.
    rerender(<ChatMark chat={{ ...ready }} current={false} />);
    expect(mark()).toHaveAttribute('data-st53', 'new');
  });

  it('not on mount, not for the open chat, not when indicators are still', () => {
    const first = render(<ChatMark chat={ready} current={false} />);
    expect(mark()).toHaveAttribute('data-st53', 'new');
    first.unmount();

    const open = render(<ChatMark chat={answering} current />);
    expect(mark()).toBeNull();
    open.rerender(<ChatMark chat={ready} current />);
    expect(mark()).toBeNull();
    open.unmount();

    document.documentElement.dataset.motion = 'off';
    const still = render(<ChatMark chat={answering} current={false} />);
    still.rerender(<ChatMark chat={ready} current={false} />);
    expect(mark()).toHaveAttribute('data-st53', 'new');
  });

  it('opening the chat during the finish ends it at once', () => {
    const { rerender } = render(<ChatMark chat={answering} current={false} />);
    rerender(<ChatMark chat={ready} current={false} />);
    expect(mark()).toHaveAttribute('data-st53', 'finishing');
    rerender(<ChatMark chat={ready} current />);
    expect(mark()).toBeNull();
  });
});

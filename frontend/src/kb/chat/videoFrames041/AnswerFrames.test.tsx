import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KbAnswerFrame } from '../../../api/kb/types.gen';
import { KbApiError } from '../../api/client';
import { AnswerFrames } from './AnswerFrames';

const mocks = vi.hoisted(() => ({ call: vi.fn(), create: vi.fn(), revoke: vi.fn() }));
vi.mock('../../state/context', () => ({ useServices: () => ({ client: { call: mocks.call } }) }));

const saved: KbAnswerFrame = {
  material_id: 'mat-old', message_id: 'msg-original-answer', frame_id: 'frame-saved',
  label: 'Conference clip', timestamp_ms: 65_234, pinned: false, retained: true,
};
const BYTES = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n08AAAAASUVORK5CYII=';

describe('Saved frames in read-only chat history', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockReturnValue('blob:historical-frame');
    const Url = class extends URL {
      static override createObjectURL = mocks.create;
      static override revokeObjectURL = mocks.revoke;
    };
    vi.stubGlobal('URL', Url);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows only retained frames and opens the exact historical frame on click', async () => {
    mocks.call.mockResolvedValue({
      frame_id: saved.frame_id, media_type: 'image/png', data: BYTES, size: atob(BYTES).length,
    });
    render(<AnswerFrames chatId="chat-original" readOnly frames={[saved, {
      ...saved, frame_id: 'ephemeral-new', pinned: false, retained: false,
    }]} />);
    expect(screen.getByText(/Conference clip.*01:05\.234/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /Pin frame/ })).toBeNull();
    expect(mocks.call).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Show saved frame at 01:05\.234/ }));
    expect(await screen.findByRole('img', { name: 'Conference clip at 01:05.234' })).toHaveAttribute('src', 'blob:historical-frame');
    expect(mocks.call).toHaveBeenCalledExactlyOnceWith('GET /kb/chats/{chat_id}/messages/{message_id}/frames/{frame_id}', {
      path: { chat_id: 'chat-original', message_id: 'msg-original-answer', frame_id: 'frame-saved' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Hide saved frame/ }));
    expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith('blob:historical-frame');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('honors current access denial even when history still lists old metadata', async () => {
    mocks.call.mockRejectedValue(new KbApiError(404, 'Saved frame no longer available.'));
    render(<AnswerFrames chatId="chat-original" readOnly frames={[saved]} />);
    fireEvent.click(screen.getByRole('button', { name: /Show saved frame/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Saved frame no longer available.');
    expect(screen.queryByRole('img')).toBeNull();
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';

// prefers-reduced-motion: reduce — set before Motion first reads it (this file only).
vi.stubGlobal('matchMedia', (query: string) => ({
  matches: query.includes('prefers-reduced-motion'),
  media: query,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
}));

const centre = () => screen.getByRole('region', { name: 'Chat' });
describe('Paper chat with reduced motion', () => {
  it('uses a calm work line with no canvas in the foreground or sidebar', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.hold = true;
    renderKb({ world });
    const side = screen.getByRole('region', { name: 'Chats' });
    await user.click(await within(side).findByRole('button', { name: /Why is there a logarithm/ }));
    await within(centre()).findByRole('article', { name: 'Answer' });
    expect(centre().querySelector('.kb-chat__backdrop')).toBeNull();
    await user.click(screen.getByTestId('message-input'));
    await user.keyboard('And the base of the logarithm?{Enter}');
    const timer = await within(centre()).findByRole('timer');
    expect(timer.closest('.th')).toHaveAttribute('data-level', 'calm');
    expect(centre().querySelector('.kb-chat__backdrop')).toBeNull();
    expect(side.querySelector('.sd-row canvas')).toBeNull();
    expect(side.querySelector('.sl53i[data-k="pulse"] i')).toBeInTheDocument();
  });
});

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
describe('Home with reduced motion', () => {
  it('opens the first question and a calm work line without an animated field', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.hold = true;
    renderKb({ world });
    await within(screen.getByRole('region', { name: 'Chats' })).findByRole('region', { name: 'Pinned' });
    expect(centre().querySelector('.hm-word')).toHaveTextContent('library');
    expect(centre().querySelector('.kb-fx-field')).toBeNull();
    await user.click(screen.getByTestId('message-input'));
    await user.keyboard('What is entropy?{Enter}');
    await within(centre()).findByRole('article', { name: 'Your question' });
    const summary = (await within(centre()).findByRole('timer')).closest('.th__sum')!;
    expect(summary.closest('.th')).toHaveAttribute('data-level', 'calm');
    expect(summary.querySelector('.th__mark--live')).toHaveAttribute('aria-hidden', 'true');
    expect(centre().querySelector('.hm-title')).toBeNull();
  });
});

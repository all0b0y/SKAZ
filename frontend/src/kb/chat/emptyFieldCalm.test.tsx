import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';

describe('Home with limited motion', () => {
  it.each(['calm', 'off'] as const)('keeps scope selection usable in %s without a field canvas', async (motion) => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld(), prefs: { motion } });
    await within(screen.getByRole('region', { name: 'Chats' })).findByRole('region', { name: 'Pinned' });
    const centre = screen.getByRole('region', { name: 'Chat' });
    expect(centre.closest('.kb-app')).toHaveAttribute('data-motion', motion);
    expect(centre.querySelector('.kb-fx-field')).toBeNull();
    const wiki = within(centre).getByRole('radio', { name: 'Wiki' });
    await user.click(wiki);
    expect(wiki).toHaveAttribute('aria-checked', 'true');
    expect(centre.querySelector('.hm-word')).toHaveTextContent('wiki');
  });
});

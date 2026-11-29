import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { baseWorld } from '../test/fakeBridge';

describe('the ready library', () => {
  it('opens a bounded first page, navigates away and back, and keeps the library count', async () => {
    const world = baseWorld();
    const template = world.materials[0]!;
    world.materials = Array.from({ length: 115 }, (_, n) => ({ ...template, id: `m-${n}`, title: `Lecture ${String(n).padStart(3, '0')}`, created_at: new Date(2026, 0, n + 1).toISOString() }));
    const { fake } = renderKb({ world, prefs: { section: 'materials' } });
    const user = userEvent.setup();
    const side = await screen.findByRole('button', { name: 'All materials · 115' });
    await user.click(side);
    const panel = within(await screen.findByRole('region', { name: 'All materials' }));
    await panel.findByRole('button', { name: 'Lecture 114' });
    expect(panel.getAllByRole('row')).toHaveLength(51);
    expect(panel.queryByRole('button', { name: 'Lecture 064' })).toBeNull();
    const catalogCalls = () => fake.calls.filter((c) => c.path === '/kb/materials' && c.method === 'GET');
    expect(catalogCalls().every((c) => Number(c.query?.limit) > 0 && Number(c.query?.limit) <= 51)).toBe(true);
    await user.click(panel.getByRole('button', { name: 'Next page' }));
    await panel.findByRole('button', { name: 'Lecture 064' });
    expect(panel.queryByRole('button', { name: 'Lecture 114' })).toBeNull();
    expect(catalogCalls().some((c) => c.query?.after_id === 'm-65')).toBe(true);
    await user.click(panel.getByRole('button', { name: 'Previous page' }));
    await panel.findByRole('button', { name: 'Lecture 114' });
    expect(side).toHaveTextContent('115');
  });
});

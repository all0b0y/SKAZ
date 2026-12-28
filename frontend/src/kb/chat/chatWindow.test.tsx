import { expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fakeBridge';

it('keeps a bounded recent list and lets the last chat be found, opened and searched for', async () => {
  const world = chatWorld();
  const template = world.chats[0]!;
  world.chats = Array.from({ length: 101 }, (_, i) => ({ ...template, id: `ct-${String(i).padStart(3, '0')}`, title: `Thread ${i}`, pinned: i === 0, messages: [], last_preview: '' }));
  const { services, fake } = renderKb({ world, prefs: { section: 'chats' } });
  fireEvent.click(await screen.findByRole('button', { name: 'All chats · 101' }));
  const panel = within(await screen.findByRole('region', { name: 'All chats' }));
  await panel.findByRole('button', { name: 'Thread 100' });
  expect(services.chats.getState().list.length).toBeLessThan(60);
  expect(panel.getAllByRole('row')).toHaveLength(50);
  const step = (name: string) => fireEvent.click(panel.getByRole('button', { name }));
  step('Next page'); await panel.findByRole('button', { name: 'Thread 50' });
  step('Next page'); await panel.findByRole('button', { name: 'Thread 0' });
  expect(panel.getAllByRole('row')).toHaveLength(1);
  expect(panel.getByRole('button', { name: 'Next page' })).toBeDisabled();
  step('Previous page'); await panel.findByRole('button', { name: 'Thread 50' });
  fireEvent.change(panel.getByRole('searchbox'), { target: { value: 'Thread 100' } });
  await panel.findByRole('button', { name: 'Thread 100' });
  expect(panel.getAllByRole('row')).toHaveLength(1);
  step('Thread 100'); expect(services.chats.getState().currentId).toBe('ct-100');
  expect(fake.calls.filter((c) => c.path === '/kb/chats' && c.method === 'GET').every((c) => Number(c.query?.limit) <= 51)).toBe(true);
});

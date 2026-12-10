import { expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { docWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

it('moves a material dragged from the last page even after its sidebar summary was evicted', async () => {
  const world = docWorld();
  const inbox = world.folders.find((f) => f.system)!;
  const target = world.folders.find((f) => !f.system)!;
  const template = world.materials.find((m) => m.status === 'ready')!;
  world.materials = Array.from({ length: 51 }, (_, i) => ({ ...template, folder_id: inbox.id, id: `off-${String(i).padStart(2, '0')}`, title: `Paper ${i}`, created_at: '2026-04-03' }));
  const { fake } = renderKb({ world, prefs: { section: 'materials' } });
  fireEvent.click(await screen.findByRole('button', { name: 'All materials · 51' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
  const row = (await screen.findByRole('button', { name: 'Paper 0' })).closest('tr')!;
  const data = new Map<string,string>();
  const dataTransfer = { get types() { return [...data.keys()]; }, setData: (k:string,v:string) => data.set(k,v), getData: (k:string) => data.get(k) ?? '', dropEffect:'move' };
  fireEvent.dragStart(row, { dataTransfer });
  const destination = within(screen.getByRole('list', { name:'Folders' })).getByRole('button', {name: new RegExp(`^${target.name}`)});
  fireEvent.drop(destination, { dataTransfer }); fireEvent.dragEnd(row, { dataTransfer });
  await waitFor(() => expect(fake.world.materials.find((m) => m.id === 'off-00')?.folder_id).toBe(target.id));
});

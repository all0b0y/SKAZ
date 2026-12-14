import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { createServices, KbServicesProvider } from '../state/context';
import { createFakeBridge } from '../test/fakeBridge';
import { ClipArea } from './ClipArea';

it('[feature:media.area] saves a reverse drag in image coordinates, copies matching words and can return to it', async () => {
  const fake = createFakeBridge();
  const material = fake.world.materials[0]!;
  material.kind = 'image';
  const services = createServices(fake.bridge);
  const user = userEvent.setup();
  const { container } = render(<KbServicesProvider services={services}>
    <ClipArea material={material} regions={[
      { text: 'Memory', rect: { x: 0.3, y: 0.3, w: 0.1, h: 0.2 } },
      { text: 'Other', rect: { x: 0, y: 0.2, w: 0.1, h: 0.1 } },
    ]}><img alt="Scan" /></ClipArea>
  </KbServicesProvider>);
  await user.click(screen.getByRole('button', { name: 'Select an area' }));
  const layer = container.querySelector<HTMLElement>('.kb-area__layer')!;
  layer.getBoundingClientRect = () => new DOMRect(12, 10, 200, 100);
  fireEvent.pointerDown(layer, { pointerId: 1, button: 0, clientX: 162, clientY: 85 });
  fireEvent.pointerUp(layer, { pointerId: 1, button: 0, clientX: 62, clientY: 35 });
  await user.click(await screen.findByRole('button', { name: 'Copy the text in it' }));
  await waitFor(async () => expect(await navigator.clipboard.readText()).toBe('Memory'));
  await user.click(screen.getByRole('button', { name: 'Save fragment' }));
  await waitFor(() => expect(fake.world.clips?.m1?.[0]?.target).toEqual({
    kind: 'area', page: null, slide: null, rect: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
  }));
  await user.click(await screen.findByRole('button', { name: 'Memory' }));
  await user.click(await screen.findByRole('button', { name: 'Ask' }));
  expect(services.composer.getState().queue.at(-1)).toMatchObject({ kind: 'quote', quote: { text: 'Memory' } });
});

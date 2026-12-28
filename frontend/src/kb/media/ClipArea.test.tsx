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

it('[feature:media.area] waits for a mixed PDF’s picture text before asking about the selected area', async () => {
  const fake = createFakeBridge();
  const material = fake.world.materials[0]!;
  material.kind = 'pdf';
  fake.world.textRegions = { [material.id]: { engine: 'vision', regions: [
    { page: 2, text: 'A scanned word', confidence: .93, rect: { x: .24, y: .38, w: .04, h: .03 } },
    { page: 2, text: 'Printed caption', confidence: null, rect: { x: .2, y: .8, w: .2, h: .1 } },
  ] } };
  const call = fake.requestMock.getMockImplementation()!;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  fake.requestMock.mockImplementation(async (req) => {
    if (req.path.endsWith('/text-regions')) { await pending; }
    return call(req);
  });
  const services = createServices(fake.bridge);
  const user = userEvent.setup();
  const { container } = render(<KbServicesProvider services={services}>
    <ClipArea material={material} page={2}><img alt="Page 2" /></ClipArea>
  </KbServicesProvider>);
  await user.click(screen.getByRole('button', { name: 'Select an area' }));
  const layer = container.querySelector<HTMLElement>('.kb-area__layer')!;
  layer.getBoundingClientRect = () => new DOMRect(0, 0, 200, 200);
  fireEvent.pointerDown(layer, { pointerId: 1, button: 0, clientX: 20, clientY: 40 });
  fireEvent.pointerUp(layer, { pointerId: 1, button: 0, clientX: 90, clientY: 110 });
  const ask = await screen.findByRole('button', { name: 'Ask' });
  expect(ask).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Copy the text in it' })).toBeDisabled();
  finish();
  await waitFor(() => expect(ask).toBeEnabled());
  await user.click(ask);
  expect(services.composer.getState().queue.at(-1)).toMatchObject({ kind: 'quote', quote: { text: 'A scanned word' } });
});

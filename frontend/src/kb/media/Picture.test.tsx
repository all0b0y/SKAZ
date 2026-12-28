import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { createServices, KbServicesProvider } from '../state/context';
import { createFakeBridge } from '../test/fakeBridge';
import { Picture } from './Picture';

it('[feature:media.image] fits, enlarges and turns the source together with its local text layer', async () => {
  const { world, bridge } = createFakeBridge();
  const material = world.materials[0]!;
  world.textRegions = { [material.id]: { engine: 'tesseract', regions: [
    { text: 'Savings', confidence: .9, page: null, rect: { x: .2, y: .5, w: .3, h: .2 } },
  ] } };
  render(<KbServicesProvider services={createServices(bridge)}><Picture material={material} src="data:image/webp;base64,UklGRg==" /></KbServicesProvider>);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Zoom in' }));
  expect(screen.getByText('125%')).toBeVisible();
  await user.click(screen.getByText('Rotate'));
  await user.click(screen.getByText('Fit'));
  expect(screen.getByText('100%')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Text' }));
  const panel = screen.getByRole('region', { name: 'Found in the picture' });
  expect(await within(panel).findByText('Savings')).toBeVisible();
  const image = screen.getByRole('img', { name: material.title });
  expect(image.parentElement!.style.transform).toContain('rotate(90deg)');
  expect(image.nextElementSibling).toHaveStyle({ left: '20%', top: '50%' });
});

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { createServices, KbServicesProvider } from '../state/context';
import { createFakeBridge } from '../test/fakeBridge';
import { MotionProvider } from '../ui/motion';
import { Figures } from './Figures';

async function open(passed: boolean, unit: 'px' | 'pt' = 'pt', marks = 1) {
  const { world, bridge } = createFakeBridge();
  const material = world.materials[0]!;
  const axis = { scale: 'linear' as const, label: null, min: 0, max: 10, ticks: [{ label: '0', value: 0 }, { label: '10', value: 10 }] };
  world.figures = { [material.id]: [{ id: 'fig-1-1', page: 1, rect: { x: .2, y: .4, w: .6, h: .4 },
    source: 'vector', caption: 'Figure 1 · Savings', regions: [], data: {
      chart: 'line', x: axis, y: axis, series: [{ name: 'A', points: [{ x: 2, y: 3, how: 'drawing', error: null }] }],
      check: { passed, unit, max_offset: passed ? .2 : .6, marks },
    } }] };
  const user = userEvent.setup();
  const services = createServices(bridge);
  render(<KbServicesProvider services={services}><MotionProvider>
    <Figures material={material} image={{ page: 1, width: 600, height: 800, image: 'data:image/webp;base64,UklGRg==' }}
      load={() => services.client.call('GET /kb/materials/{material_id}/figures', { path: { material_id: material.id } })} />
  </MotionProvider></KbServicesProvider>);
  await user.click(await screen.findByText('Figure 1 · Savings'));
  return { user, dialog: within(await screen.findByRole('dialog')) };
}

it('[feature:media.figures] compares checked marks, copies provenance and keeps a figure', async () => {
  const { user, dialog } = await open(true);
  expect(dialog.getByRole('slider')).toBeInTheDocument();
  await user.click(dialog.getByText('Original'));
  expect(dialog.queryByRole('slider')).toBeNull();
  await user.click(dialog.getByText('Redrawn'));
  expect(dialog.getByRole('img', { name: 'Redrawn chart' })).toBeInTheDocument();
  await user.click(dialog.getByText('Copy as table'));
  expect(await navigator.clipboard.readText()).toContain('A\t2\t3\tFrom the drawing');
  await user.click(dialog.getByText('Save figure'));
  expect(await dialog.findByText('Remove saved figure')).toBeInTheDocument();
});

it('[feature:media.figures] keeps a failed overlay in draft with no redraw controls', async () => {
  const { dialog } = await open(false);
  expect(dialog.getByText(/Draft · check failed/)).toBeInTheDocument();
  expect(dialog.queryByText('Redrawn')).toBeNull();
  expect(dialog.queryByText('Compare')).toBeNull();
});

it('[feature:media.figures] never approves a vector figure using a pixel-based check', async () => {
  const { dialog } = await open(true, 'px');
  expect(dialog.getByText(/Draft · check failed/)).toBeInTheDocument();
  expect(dialog.queryByText('Redrawn')).toBeNull();
  expect(dialog.queryByRole('img', { name: 'Redrawn chart' })).toBeNull();
});

it('[feature:media.figures] shows the table without claiming precision when the overlay is unavailable', async () => {
  const { dialog } = await open(false, 'pt', 0);
  await waitFor(() => expect(dialog.getByText('Draft · overlay not verified')).toBeVisible());
  expect(dialog.getByRole('table')).toBeVisible();
  expect(dialog.queryByText(/largest difference/)).toBeNull();
  expect(dialog.queryByText('Redrawn')).toBeNull();
  expect(dialog.queryByRole('slider')).toBeNull();
});

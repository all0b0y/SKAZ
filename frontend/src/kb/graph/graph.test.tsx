import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createServices, KbServicesProvider } from '../state/context';
import { renderKb } from '../test/renderKb';
import { createFakeBridge, docWorld } from '../test/fakeBridge';
import { GraphPanel } from './GraphPanel';

const query = (media: string, matches: boolean) => {
  const target = Object.assign(new EventTarget(), { media, matches });
  return { target, add: vi.spyOn(target, 'addEventListener'), remove: vi.spyOn(target, 'removeEventListener') };
};

describe('Graph of connections (v4/v5)', () => {
  it('opens wide on the right from the side panel, with counts, legend and the selected node card', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: docWorld(), prefs: { section: 'graph' } });
    await user.click(await screen.findByRole('button', { name: 'Open the graph' }));
    const panel = await screen.findByRole('complementary', { name: 'Graph of connections' });
    expect(panel).toHaveAttribute('data-view', 'graph');
    expect(await within(panel).findByText('22 concepts · 4 folders')).toBeInTheDocument();
    const canvas = within(panel).getByRole('img', { name: /Graph of 22 pages and 29 links/ });
    expect(within(panel).getByText(/rings — concept in several folders/)).toBeInTheDocument();
    expect(within(panel).getByText(/dashed — link across folders/)).toBeInTheDocument();
    // The busiest hub is selected first; the card shows its folders and sources.
    expect(within(panel).getByText('Entropy', { selector: 'b' })).toBeInTheDocument();
    expect(within(panel).getByText('10 connections')).toBeInTheDocument();
    expect(await within(panel).findByRole('button', { name: 'Recording: Lecture 8 — entropy, 08:12' })).toBeInTheDocument();
    // Keyboard: arrows choose, Enter opens the page.
    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    await waitFor(() => expect(within(panel).queryByText('Entropy', { selector: 'b' })).not.toBeInTheDocument());
    fireEvent.keyDown(canvas, { key: 'ArrowLeft' });
    expect(await within(panel).findByText('Entropy', { selector: 'b' })).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Open page' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Entropy' })).toBeInTheDocument();
    expect(fake.calls.filter((c) => c.path === '/kb/graph')).toHaveLength(1);
  });

  it('filters by folder and says so when there is nothing yet', async () => {
    const user = userEvent.setup();
    const { services, fake } = renderKb({ world: docWorld() });
    await screen.findByRole('navigation', { name: 'Sections' });
    services.ui.getState().openGraph();
    const panel = await screen.findByRole('complementary', { name: 'Graph of connections' });
    await within(panel).findByText('22 concepts · 4 folders');
    await user.selectOptions(within(panel).getByRole('combobox', { name: 'Folder' }), 'math');
    expect(await within(panel).findByText('4 concepts · 1 folder')).toBeInTheDocument();
    fake.world.graph = { nodes: [], edges: [] };
    await user.selectOptions(within(panel).getByRole('combobox', { name: 'Folder' }), '');
    expect(await within(panel).findByText('No connections yet')).toBeInTheDocument();
  });

  it('"Show the graph" from a page selects that page; the count names every kind of node drawn (QA C22, C6)', async () => {
    const world = docWorld();
    world.graph.nodes.push({ id: 'p-note8', kind: 'note', title: 'Notes: Lecture 8 — entropy', folder_ids: ['phys'], degree: 0, hub: false });
    const { services } = renderKb({ world });
    await screen.findByRole('navigation', { name: 'Sections' });
    services.ui.getState().openGraph('g-second');
    const panel = await screen.findByRole('complementary', { name: 'Graph of connections' });
    expect(await within(panel).findByText('Second law', { selector: 'b' })).toBeInTheDocument();
    expect(within(panel).getByText('22 concepts · 1 other page · 4 folders')).toBeInTheDocument();
    services.ui.getState().openGraph('g-temp');
    expect(await within(panel).findByText('Temperature', { selector: 'b' })).toBeInTheDocument();
  });

  it('resumes cooling after a queued reduced-motion repaint, stops on reduce, and cleans up', async () => {
    const layout = await import('./layout');
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    const flush = () => act(() => {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) { callback(performance.now()); }
    });
    const motion = query('(prefers-reduced-motion: reduce)', true);
    const theme = query('(prefers-color-scheme: dark)', false);
    const mediaTargets = new Map([
      [motion.target.media, motion.target],
      [theme.target.media, theme.target],
    ]);
    vi.stubGlobal('matchMedia', (media: string) => {
      const existing = mediaTargets.get(media);
      if (existing) { return existing; }
      // Motion's own preference query must not share the graph's subscription spies.
      const target = Object.assign(new EventTarget(), { media, matches: false });
      mediaTargets.set(media, target);
      return target;
    });
    const setReduced = (matches: boolean) => act(() => {
      motion.target.matches = matches;
      motion.target.dispatchEvent(new Event('change'));
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const create = vi.spyOn(layout, 'createSim');
    const alpha = () => {
      const last = create.mock.results.at(-1);
      if (last?.type !== 'return') { throw new Error('No graph simulation'); }
      return last.value.alpha;
    };
    const html = document.documentElement;
    const previous = html.dataset.motion;
    html.dataset.motion = 'full';
    const services = createServices(createFakeBridge(docWorld()).bridge, null);
    const view = render(<KbServicesProvider services={services}><GraphPanel /></KbServicesProvider>);
    try {
      const canvas = await screen.findByTestId('graph-canvas');
      flush();
      expect(alpha()).toBe(0);
      expect(frames.size).toBe(0);
      fireEvent.wheel(canvas, { deltaY: -100, clientX: 40, clientY: 40 });
      expect(frames.size).toBe(1);

      setReduced(false);
      const before = alpha();
      expect(before).toBeGreaterThan(layout.ALPHA_MIN);
      expect(frames.size).toBe(1);
      flush();
      expect.soft(alpha(), 'the first frame cools the new simulation').toBeLessThan(before);
      expect.soft(frames.size, 'an active simulation schedules the next frame without input').toBe(1);

      setReduced(true);
      flush();
      expect(alpha()).toBe(0);
      expect(frames.size).toBe(0);

      fireEvent.wheel(canvas, { deltaY: 100, clientX: 40, clientY: 40 });
      expect(frames.size).toBe(1);
      view.unmount();
      for (const { add, remove } of [motion, theme]) {
        expect(add).toHaveBeenCalled();
        expect(remove.mock.calls).toHaveLength(add.mock.calls.length);
        for (const call of add.mock.calls) { expect(remove).toHaveBeenCalledWith(...call); }
      }
      setReduced(false);
      expect(frames.size).toBe(0);
    } finally {
      view.unmount();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      if (previous === undefined) { delete html.dataset.motion; }
      else { html.dataset.motion = previous; }
    }
  });

  it('opens a large graph without running synchronous layout and cancels its frame on close', async () => {
    const world = docWorld();
    world.graph.nodes.push(...Array.from({ length: 500 }, (_, i) => ({
      id: `large-${i}`, kind: 'concept' as const, title: `Concept ${i}`, folder_ids: [], degree: 0, hub: false,
    })));
    const queued = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      queued.set(++id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (frame: number) => { queued.delete(frame); });
    const simulate = vi.spyOn(await import('./layout'), 'step');
    const services = createServices(createFakeBridge(world).bridge, null);
    const view = render(<KbServicesProvider services={services}><GraphPanel /></KbServicesProvider>);
    try {
      await screen.findByTestId('graph-canvas');
      expect(simulate).not.toHaveBeenCalled();
      expect(queued.size).toBe(1);
      view.unmount();
      expect(queued.size).toBe(0);
    } finally {
      view.unmount();
      simulate.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

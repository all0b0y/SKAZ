import { expect, it } from 'vitest';
import { KbClient } from '../api/client';
import { createExploreClient } from '../api/explore';
import { createDiscoveryClient } from '../explore/clients';
import { createBrowserFake } from './browserFake';

it('[feature:explore.search] loads papers and topics over the browser bridge and searches without duplicating papers', async () => {
  const { bridge } = createBrowserFake();
  const client = new KbClient(bridge);
  const api = createExploreClient(client);
  const discovery = createDiscoveryClient(client);
  expect((await client.call('GET /kb/explore/map', { query: {} })).areas.length).toBeGreaterThan(0);
  const papers = async () => (await api.findings()).groups.flatMap((group) => group.findings);
  const initial = await papers();
  expect(initial.length).toBeGreaterThan(0);
  const started = await api.start({ query: 'entropy' });
  const result = await api.run(started.id);
  expect(result.state).toBe('done');
  expect((await api.searches()).items[0]).toMatchObject({ id: started.id, name: 'entropy' });
  const candidates = await discovery.candidates(started.id);
  expect(candidates.items[0]?.work.title).toMatch(/entropy/i);
  expect(await discovery.fits(started.id, candidates.items[0]!.candidate_id)).toMatchObject({ overridden: true });
  expect(await papers()).toHaveLength(initial.length);
  await api.dismiss(initial[0]!.id);
  expect(await papers()).toHaveLength(initial.length - 1);
});

it('[feature:explore.search] opens a real harness discussion and adds the source to the harness library only when asked', async () => {
  const { world, bridge } = createBrowserFake();
  const api = createExploreClient(new KbClient(bridge));
  const paper = (await api.findings()).groups[0]!.findings[0]!;
  const size = world.materials.length;
  const discussion = await api.discuss(paper.id);
  expect(world.chats.find((chat) => chat.id === discussion.chat_id)?.title).toBe(paper.work.title);
  expect(world.materials).toHaveLength(size);
  const kept = await api.add_to_materials(paper.id);
  expect(world.materials.find((item) => item.id === kept.material_id)?.title).toBe(paper.work.title);
  expect(await api.discuss(paper.id)).toMatchObject({ chat_id: discussion.chat_id, material_id: kept.material_id });
  expect(world.materials).toHaveLength(size + 1);
});

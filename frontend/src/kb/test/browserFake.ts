// The browser smoke's bridge (scripts/kb-u2.smoke.spec.ts): the one fake backend (fakeKb.ts) over
// the chat world, with a real-feeling round trip. Pure — no test-runner imports. A fake on the
// external seam: it shows the UI's handling of contract-shaped answers; the real backend is
// exercised by the Electron smoke (kb-shell).

import type { BridgeApi } from '../../api/bridge';
import { fakeDictate, fakeRequest, serveFake } from './fakeKb';
import type { FakeWorld } from './fakeKb';
import { chatWorld } from './fixtures';
import { browserExplore } from './browserExplore';

export interface BrowserFake {
  world: FakeWorld;
  bridge: Pick<BridgeApi, 'request'> & Partial<BridgeApi>;
}

export function createBrowserFake(world: FakeWorld = chatWorld()): BrowserFake {
  const explore = browserExplore(world);
  const request = fakeRequest(async (req) => {
    const answer = serveFake(world, req) ?? explore(req) ?? { ok: false as const, status: 404, detail: `Not found: ${req.method} ${req.path}` };
    // A real round trip is never instant.
    await new Promise((r) => { setTimeout(r, 30); });
    return answer;
  });
  return {
    world,
    bridge: {
      request,
      dictate: fakeDictate(world),
      ...(world.contextParts && {
        bbCapability: async request => {
          if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: [] }; }
          if (request.op === 'skills.list') { return { kind: 'skills', skills: [] }; }
          if (request.op === 'product.list') { return { kind: 'product', interactions: [] }; }
          if (request.op !== 'usage.get' || !world.contextParts?.[request.chatId]) {
            throw new Error('No agent data for this request');
          }
          const cache = { cacheReadInput: null, cacheWriteInput: null };
          return { kind: 'usage', usage: {
            context: { usedTokens: 32_000, windowTokens: 128_000 },
            last: { ...cache, input: 30_500, cachedInput: 27_200, output: 1500, reasoningOutput: 640 },
            total: { ...cache, input: 123_000, cachedInput: 76_000, output: 8200, reasoningOutput: 1100 },
          } };
        },
      }),
      saveTextFile: async (file) => ({ saved: true, path: `/Users/me/Downloads/${file.suggested_name}` }),
      chooseMaterialFiles: async () => [{ path: '/Users/me/Downloads/paper.pdf', name: 'paper.pdf', size: 120_000 }],
      chooseStorageRoot: async () => '/Users/me/Notes',
    },
  };
}

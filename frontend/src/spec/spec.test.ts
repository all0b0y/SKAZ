// The interface spec is consistent with itself and with the r052 mockup; with SPEC_GATE=1, the interface is done.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateBridgeRequest } from '../../../electron/ipcPolicy';
import { FEATURES } from './features';
import { GAPS } from './gaps';
import type { GapId } from './gaps';
import { callsRoute, paperRequests } from './paperRoutes';
import unplaced from './unplaced-routes.json';

const ROOT = resolve(__dirname, '../../..');
const GATE = process.env.SPEC_GATE === '1';

function mockupDir(): string | null {
  const candidates = [process.env.SKAZ_MOCKUP_SRC, join(ROOT, 'skaz-chat-results/r052-paper/src/js'),
    join(ROOT, '../../skaz-chat-results/r052-paper/src/js')];
  return candidates.find((dir): dir is string => Boolean(dir && existsSync(dir))) ?? null;
}

function files(dir: string, keep: (path: string) => boolean): Array<string> {
  if (!existsSync(dir)) { return []; }
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) { return []; }
    return statSync(path).isDirectory() ? files(path, keep) : keep(path) ? [path] : [];
  });
}

// Every API route either serves a feature or is listed with a reason: 'internal: …' (no screen needs it) or
// 'dropped: …' (the owner decided to remove it). 'unplaced: …' marks a route still waiting for a decision.
const ROUTES = [...readFileSync(join(ROOT, 'frontend/src/api/kb/types.gen.ts'), 'utf8')
  .matchAll(/^ {2}"([A-Z]+ \/kb\/[^"]+)": \{/gm)].map((m) => m[1] ?? '');
const UNPLACED: Readonly<Record<string, string>> = unplaced;
const routesUsed = new Set<string>(FEATURES.flatMap((f) => f.needs.flatMap((n) => ('route' in n ? [n.route] : []))));

const gapsUsed = (): Set<GapId> => new Set(FEATURES.flatMap((f) => f.needs.flatMap((n) => ('gap' in n ? [n.gap] : []))));

describe('interface spec', () => {
  it('names each feature and each mockup action once', () => {
    const ids = FEATURES.map((f) => f.id);
    expect(ids.length).toBe(new Set(ids).size);
    const acts = FEATURES.flatMap((f) => f.acts);
    expect(acts.filter((a, i) => acts.indexOf(a) !== i)).toEqual([]);
    expect(FEATURES.filter((f) => f.needs.length === 0 || f.acts.length === 0).map((f) => f.id)).toEqual([]);
  });

  it('uses every declared gap', () => {
    const used: ReadonlySet<string> = gapsUsed();
    expect(Object.keys(GAPS).filter((id) => !used.has(id))).toEqual([]);
  });

  const dir = mockupDir();
  it.skipIf(!dir)('covers every action of the r052 mockup, and only those', () => {
    const inMockup = new Set(readdirSync(dir!).filter((n) => n.endsWith('.js') && n !== 'review.js')
      .flatMap((n) => [...readFileSync(join(dir!, n), 'utf8').matchAll(/SK\.act\('([^']+)'/g)].map((m) => m[1] ?? '')));
    const inSpec = new Set(FEATURES.flatMap((f) => f.acts));
    expect([...inMockup].filter((a) => !inSpec.has(a)).sort()).toEqual([]);
    expect([...inSpec].filter((a) => !inMockup.has(a)).sort()).toEqual([]);
  });

  it('places every API route in a feature or lists it in unplaced-routes.json', () => {
    expect(ROUTES.length).toBeGreaterThan(200);
    expect(ROUTES.filter((r) => !routesUsed.has(r) && !(r in UNPLACED))).toEqual([]);
    const stale = Object.keys(UNPLACED).filter((r) => routesUsed.has(r) || !ROUTES.includes(r));
    expect({ removeFromUnplaced: stale }).toEqual({ removeFromUnplaced: [] });
    expect(Object.entries(UNPLACED).filter(([, why]) => !/^(unplaced|internal|dropped): \S/.test(why))).toEqual([]);
  });

  it('finds real Paper calls for every placed endpoint and flags stale exclusions', () => {
    const renderer = files(join(ROOT, 'paper/src'), (p) => /\.tsx?$/.test(p)
      && !/\.(test|spec|fixture|d|gen)\.tsx?$|[\\/](test|fixtures|fake|__mocks__)[\\/]/.test(p));
    const requests = paperRequests(
      new Map(renderer.map((file) => [file, readFileSync(file, 'utf8')])),
      new Map(['kbBridge', 'toolSources', 'libraryActions'].map((name) =>
        [name, readFileSync(join(ROOT, 'electron', name + '.ts'), 'utf8')])),
    );
    const called = new Set(ROUTES.filter((route) => callsRoute(requests, route, ROUTES)));
    expect({
      missingCalls: ROUTES.filter((route) => !(route in UNPLACED) && !called.has(route)),
      removeFromUnplaced: Object.keys(UNPLACED).filter((route) => called.has(route)),
    }).toEqual({ missingCalls: [], removeFromUnplaced: [] });
    const needs = FEATURES.flatMap((f) => f.needs);
    const legacy = needs.flatMap((n) => 'legacy' in n ? [n.legacy] : []);
    expect(legacy.filter((route) => !(route in UNPLACED))).toEqual([]);
    const outsideContract = needs.flatMap((n) => 'paper' in n ? [n.paper] : []);
    expect(outsideContract.filter((route) => ROUTES.includes(route) || !callsRoute(requests, route, ROUTES))).toEqual([]);
    expect(requests.has('GET /logs')).toBe(true); // J7 lives outside the generated /kb contract.
  });

  // A page can be right and its tests green while the window refuses the request: 'method/path not allowed'.
  it('lets every request of the interface through to the backend', () => {
    const known = new Map([['agent', 'codex'], ['engine', 'codex'], ['provider', 'openrouter'], ['figure_id', 'fig-1-1'],
      ['region', '1'], ['variant', 'legacy'], ['operation', 'request-0001'], ['undo_id', '0'.repeat(32)]]);
    const passes = (route: string) => ['a', '1', 'st-1'].some((id) => {
      const [method = '', path = ''] = route.replaceAll(/\{([^}]+)\}/g, (_, name: string) => known.get(name) ?? id).split(' ');
      return !validateBridgeRequest({ method, path })?.startsWith('method/path not allowed');
    });
    // The main process asks for these itself: adding a tool needs its own dialog, sharing needs a file on disk.
    const own = ['GET /kb/materials/{material_id}/share-file', 'POST /kb/settings/tools', 'POST /kb/settings/tools/check'];
    expect(ROUTES.filter((route) => !(route in UNPLACED) && !passes(route))).toEqual(own);
  });

  it('distinguishes dynamic requests from types, comments, unrelated functions and reserved paths', () => {
    const requests = paperRequests(new Map([
      ['main.ts', "import('./chat')"],
      ['unused.ts', "import { get } from './core'; get('/kb/unused')"],
      ['model.ts', "export const chatPath = (id: string) => '/kb/chats/' + encodeURIComponent(id)"],
      ['chat.ts', `import { get, send, api } from './core';
        import { chatPath } from './model';
        type Example = 'POST /kb/graph';
        // get('/kb/unused')
        function local(get: Function) { get('/kb/unused'); }
        const ignored = '/kb/unused';
        const url = chatPath(id) + '/messages/' + encodeURIComponent(messageId);
        send('POST', url + '/save');
        api.request({ method: 'GET', path: '/kb/graph' });
        get('/kb/chats/archived');
        const base = update ? '/kb/paper/materials/' : '/kb/materials/';
        send(update ? 'PATCH' : 'DELETE', base + encodeURIComponent(id));
      `],
    ]));
    expect(callsRoute(requests, 'GET /kb/chats/{chat_id}', ['GET /kb/chats/archived'])).toBe(false);
    expect(requests).toEqual(new Set(['POST /kb/chats/*/messages/*/save', 'GET /kb/graph',
      'GET /kb/chats/archived', 'PATCH /kb/paper/materials/*', 'DELETE /kb/materials/*']));
  });

  it('requires both an IPC action in Paper and a request in its desktop handler', () => {
    const desktop = new Map([['toolSources', `
      function check() { return post('/kb/settings/tools/check', {}); }
      function connect() { return post('/kb/settings/tools', {}); }
    `]]);
    const renderer = new Map([['main.ts', `
      import { api } from './core';
      api.checkToolSource(kind, source);
      function unrelated(api: any) { api.connectToolSource(id); }
    `]]);
    expect(paperRequests(renderer, desktop)).toEqual(new Set(['POST /kb/settings/tools/check']));
    expect(paperRequests(renderer)).toEqual(new Set());
  });

  it.runIf(GATE)('gate: no route waits for a place in the interface', () => {
    expect(Object.keys(UNPLACED).filter((r) => UNPLACED[r]?.startsWith('unplaced:'))).toEqual([]);
  });

  it.runIf(GATE)('gate: no feature waits on a gap', () => {
    expect([...gapsUsed()].sort((a: string, b: string) => a.localeCompare(b))).toEqual([]);
  });

  it.runIf(GATE)('gate: every feature and every closed gap has a test tagged with it', () => {
    const tests = [
      ...files(join(ROOT, 'frontend/src'), (p) => /\.(test|spec)\.tsx?$/.test(p) && !p.includes(`${join('src', 'spec')}`)),
      ...files(join(ROOT, 'electron'), (p) => /\.(test|spec)\.ts$/.test(p)),
      ...files(join(ROOT, 'scripts'), (p) => /\.spec\.ts$/.test(p)),
      ...files(join(ROOT, 'backend/tests'), (p) => p.endsWith('.py')),
    ].map((p) => readFileSync(p, 'utf8')).join('\n');
    expect(FEATURES.map((f) => f.id).filter((id) => !tests.includes(`[feature:${id}]`))).toEqual([]);
  });
});

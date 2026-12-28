import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { kbRouteRules, validateBridgeRequest } from '../../../electron/ipcPolicy';
import { FAKE_ROUTES } from '../kb/test/fakeKb';
import { callsRoute, paperRequests } from '../spec/paperRoutes';

describe('Electron IPC policy — knowledge library (/kb) routes of the new interface', () => {
  it('allows exactly the WR6 Notes POST and rejects its neighbours', () => {
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/materials/m1/notes' })).toBeNull();
    for (const request of [
      { method: 'PUT', path: '/kb/materials/m1/notes' },
      { method: 'POST', path: '/kb/materials/m1/notes/extra' },
      { method: 'POST', path: '/kb/materials/m1/notes-all' },
    ]) { expect(validateBridgeRequest(request)).not.toBeNull(); }
  });
  it('allows exactly the library, folder, material and notification calls the shell makes', () => {
    const allowed: Array<[string, string]> = [
      ['GET', '/kb/library'], ['POST', '/kb/library'], ['POST', '/kb/library/retry'], ['GET', '/kb/library/known'],
      ['GET', '/kb/folders'], ['POST', '/kb/folders'],
      ['PATCH', '/kb/folders/fld_1'], ['DELETE', '/kb/folders/fld_1'],
      ['GET', '/kb/materials'], ['GET', '/kb/materials/mat_1'],
      ['GET', '/kb/notifications'],
    ];
    for (const [method, path] of allowed) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).toBeNull();
    }
  });

  it('refuses neighbouring methods and paths no screen of this package uses', () => {
    // PATCH/DELETE of a material and the wiki page list became U3 routes; ⌘K search and the
    // notification cross became U2 routes (see the package-2 blocks below).
    const refused: Array<[string, string]> = [
      ['DELETE', '/kb/library'], ['PUT', '/kb/library'],
      ['DELETE', '/kb/folders'], ['GET', '/kb/folders/fld_1/files'],
      ['POST', '/kb/materials'], ['PUT', '/kb/materials/mat_1'], ['GET', '/kb/materials/mat_1/file'],
      ['GET', '/kb/notifications/n1'], ['PUT', '/kb/wiki/pages/p1'], ['POST', '/kb/wiki/pages/p1/delete-preview'], ['GET', '/kb'],
    ];
    for (const [method, path] of refused) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });

  it('allows the package-2 calls of chat, composer, ⌘K, notifications, settings and first launch (U2)', () => {
    const allowed: Array<[string, string]> = [
      ['GET', '/kb/chats'], ['POST', '/kb/chats'], ['GET', '/kb/chats/events'], ['PUT', '/kb/chats/last-choice'],
      ['GET', '/kb/chats/archived'], ['POST', '/kb/chats/c1/archive'], ['POST', '/kb/chats/c1/restore'],
      ['GET', '/kb/chats/c1'], ['PATCH', '/kb/chats/c1'], ['DELETE', '/kb/chats/c1'],
      ['POST', '/kb/chats/c1/messages/m1/branch'],
      ['GET', '/kb/chats/c1/events'], ['POST', '/kb/chats/c1/messages/m1/save'],
      ['POST', '/kb/chats/c1/save'], ['POST', '/kb/chats/c1/read'], ['GET', '/kb/chats/c1/export'],
      ['GET', '/kb/mentions'],
      ['POST', '/kb/notifications/n1/resolve'], ['POST', '/kb/notifications/n1/dismiss'], ['POST', '/kb/notifications/read'],
      ['GET', '/kb/materials/m1/corrections'], ['POST', '/kb/corrections/k1/accept'], ['POST', '/kb/corrections/k1/keep'],
      ['GET', '/kb/materials/m1/excluded'], ['POST', '/kb/materials/m1/excluded/4/restore'],
      ['GET', '/kb/search'], ['GET', '/kb/wiki/pages/p1'],
      ['GET', '/kb/settings/health'], ['POST', '/kb/settings/health/hermes-missing/install'],
      ['GET', '/kb/settings/keys'], ['PUT', '/kb/settings/keys/soniox'], ['POST', '/kb/settings/keys/openrouter/check'],
      ['GET', '/kb/settings/speech'], ['PUT', '/kb/settings/speech'], ['GET', '/kb/settings/privacy'], ['GET', '/kb/settings/about'],
      ['GET', '/kb/settings/wiki'], ['PUT', '/kb/settings/wiki'], ['POST', '/kb/wiki/connections/find'],
      ['GET', '/kb/agents'], ['PUT', '/kb/agents/default'], ['POST', '/kb/agents/hermes/install'],
      ['POST', '/kb/agents/codex/login'], ['POST', '/kb/agents/claude_code/check'],
      ['GET', '/kb/agents/install/t1'], ['POST', '/kb/agents/install/t1/cancel'],
      ['GET', '/kb/decisions'], ['PUT', '/kb/decisions/provider'], ['POST', '/kb/decisions/local/download'], ['POST', '/kb/decisions/local/cancel'],
      ['GET', '/kb/decisions/cloud-models'], ['PUT', '/kb/decisions/local/model'], ['POST', '/kb/decisions/test'], ['DELETE', '/kb/decisions/local'],
      ['POST', '/kb/materials/file'], ['POST', '/kb/materials/link'], ['POST', '/kb/materials/text'], ['POST', '/kb/materials/web'],
      ['POST', '/kb/materials/m1/ingest'], ['POST', '/kb/imports'], ['POST', '/kb/links/classify'],
    ];
    for (const [method, path] of allowed) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).toBeNull();
    }
  });

  it('keeps native chat sends and verified batch exports off the generic backend bridge', () => {
    for (const path of [
      '/kb/chats/c1/messages', '/kb/chats/c1/messages/m1/stop', '/kb/chats/c1/messages/m1/regenerate',
      '/kb/chats/c1/messages/m1/resume', '/kb/chats/c1/messages/m1/edit', '/kb/internal/bb/export-items',
    ]) {
      expect(validateBridgeRequest({ method: 'POST', path })).not.toBeNull();
    }
  });

  it('refuses package-2 neighbours no U2 screen uses', () => {
    const refused: Array<[string, string]> = [
      ['PUT', '/kb/chats/c1'], ['DELETE', '/kb/chats'], ['POST', '/kb/chats/c1/messages/m1/delete'],
      ['PUT', '/kb/settings/keys/github'], ['GET', '/kb/settings/keys/soniox'], ['DELETE', '/kb/settings/keys/soniox'],
      ['POST', '/kb/agents/other/install'], ['DELETE', '/kb/decisions/provider'], ['DELETE', '/kb/decisions/local/model'],
      ['POST', '/kb/materials/m1/excluded/x/restore'], ['POST', '/kb/dictation'], ['POST', '/kb/notifications/n1/delete'],
      ['GET', '/kb/chats/c1/events/x'], ['POST', '/kb/chats/../x/read'],
    ];
    for (const [method, path] of refused) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });

  it('keeps ids to one segment and rejects traversal through a folder id', () => {
    expect(validateBridgeRequest({ method: 'PATCH', path: '/kb/folders/a/b' })).not.toBeNull();
    expect(validateBridgeRequest({ method: 'DELETE', path: '/kb/folders/..' })).not.toBeNull();
    expect(validateBridgeRequest({ method: 'DELETE', path: '/kb/folders/%2e%2e' })).not.toBeNull();
    expect(validateBridgeRequest({ method: 'GET', path: String.raw`/kb/materials/x\y` })).not.toBeNull();
  });

  it('bounds a folder-name body like every other JSON body', () => {
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/folders', body: { name: 'Physics' } })).toBeNull();
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/folders', body: { name: 'x'.repeat(70_000) } }))
      .toMatch(/too large/);
  });
});

describe('Electron IPC policy — U3 screens (wiki page, material, all materials, add, recording, graph)', () => {
  it('allows the package-2 routes the U3 screens call', () => {
    const allowed: Array<[string, string]> = [
      ['GET', '/kb/wiki/pages/p1'],
      ['GET', '/kb/wiki/pages/p1/history'], ['POST', '/kb/wiki/pages/p1/history/1/restore'],
      ['POST', '/kb/wiki/pages/p1/blocks'], ['PUT', '/kb/wiki/pages/p1/blocks/c-1'],
      ['DELETE', '/kb/wiki/pages/p1/blocks/c-1'], ['POST', '/kb/wiki/pages/p1/blocks/c-1/recheck'],
      ['PATCH', '/kb/materials/mat_1'], ['DELETE', '/kb/materials/mat_1'],
      ['GET', '/kb/materials/mat_1/delete-preview'], ['GET', '/kb/materials/mat_1/corrections'],
      ['GET', '/kb/materials/mat_1/excluded'], ['POST', '/kb/materials/mat_1/excluded/12/restore'],
      ['POST', '/kb/materials/mat_1/ingest'],
      ['POST', '/kb/materials/file'], ['POST', '/kb/materials/link'], ['POST', '/kb/materials/text'],
      ['POST', '/kb/links/classify'],
      ['POST', '/kb/corrections/c1/revert'], ['POST', '/kb/corrections/c1/accept'],
      ['POST', '/kb/corrections/c1/keep'], ['POST', '/kb/corrections/c1/reapply'],
      ['GET', '/kb/jobs'], ['GET', '/kb/jobs/j1'], ['GET', '/kb/graph'], ['GET', '/kb/settings/wiki'],
      ['POST', '/kb/jobs/j1/continue'], ['POST', '/kb/jobs/j1/cancel'],
      ['GET', '/kb/recordings/defaults'], ['POST', '/kb/recordings'],
      ['POST', '/kb/recordings/mat_1/stop'], ['POST', '/kb/recordings/mat_1/pause'], ['POST', '/kb/recordings/mat_1/resume'],
      // F2: the material of a stopped recording reads its state to offer "Continue recording".
      ['GET', '/kb/recordings/mat_1'],
      ['POST', '/kb/imports'], ['POST', '/kb/chats'],
      // QA E10: Retry on a failed or interrupted import's material.
      ['POST', '/kb/imports/mat_1/retry'],
      // H5: a running import can be stopped from its material; H2: failed wiki jobs retried at once.
      ['POST', '/kb/imports/mat_1/cancel'], ['POST', '/kb/jobs/retry-failed'],
      // The live text after the material; the sample clock and recording settings of the existing pipeline.
      ['GET', '/kb/recordings/mat_1/live'], ['GET', '/sessions/s1/live'], ['GET', '/settings'], ['PUT', '/settings'],
    ];
    for (const [method, path] of allowed) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).toBeNull();
    }
  });

  it('refuses unknown actions, wrong methods and multi-segment ids', () => {
    const refused: Array<[string, string]> = [
      ['POST', '/kb/corrections/c1/delete'], ['GET', '/kb/corrections/c1/revert'],
      ['POST', '/kb/materials/mat_1/excluded/x/restore'], ['POST', '/kb/materials/other'],
      ['DELETE', '/kb/recordings/mat_1'], ['POST', '/kb/recordings/mat_1/delete'],
      ['GET', '/kb/recordings/mat_1/state'], ['GET', '/kb/recordings/a/b'],
      ['PUT', '/kb/wiki/pages/p1'], ['POST', '/kb/wiki/pages/p1/blocks/c-1/edit'],
      ['GET', '/kb/wiki/pages'], ['GET', '/kb/wiki/pages/a/b'], ['POST', '/kb/graph'], ['DELETE', '/kb/jobs/j1'],
      ['POST', '/kb/imports/a/b/retry'], ['GET', '/kb/imports/mat_1/retry'], ['POST', '/kb/imports/a/b/cancel'],
      ['POST', '/kb/jobs/j1/retry-failed'],
    ];
    for (const [method, path] of refused) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

// The generated contract covers the OpenAPI routes. Paper also has mounted routers and
// individual decorators with include_in_schema=False. Read those from the backend itself.
const repoRoot = process.cwd();
const ROUTE = /["'](GET|POST|PUT|PATCH|DELETE) (\/kb\/[^"'\s]*)["']/g;
const routesIn = (text: string) => [...text.matchAll(ROUTE)].map((m) => `${m[1]} ${m[2]}`);

const generatedRoutes = new Set(routesIn(readFileSync(`${repoRoot}/frontend/src/api/kb/types.gen.ts`, 'utf8')));
function hiddenPaperRoutes(): Array<string> {
  const api = join(repoRoot, 'backend/src/skaz/knowledge/api');
  const mounted = /^ROUTERS\b[^\n]*\(\r?\n([\s\S]*?)^\)/m.exec(readFileSync(join(api, '__init__.py'), 'utf8'))?.[1];
  if (!mounted) { throw new Error('Missing mounted knowledge routers'); }
  const modules = new Set([...mounted.matchAll(/^\s+(\w+)\.router,/gm)].map((m) => m[1]));
  const hidden = /\binclude_in_schema\s*=\s*False\b/;
  const routes: Array<string> = [];
  for (const file of readdirSync(api)) {
    if (!file.endsWith('.py') || !modules.has(file.slice(0, -3))) { continue; }
    const source = readFileSync(join(api, file), 'utf8');
    if (!hidden.test(source)) { continue; }
    const router = /^router\s*=\s*APIRouter\(([^)]*)\)/m.exec(source)?.[1] ?? '';
    const prefix = /\bprefix\s*=\s*["']([^"']+)["']/.exec(router)?.[1];
    if (!prefix) { throw new Error('Missing router prefix in ' + file); }
    for (const [, verb, suffix, options] of source.matchAll(/^@router\.(get|post|put|patch|delete)\(\s*["']([^"']*)["']([^)]*)\)/gm)) {
      if (!verb || suffix === undefined || options === undefined) { throw new Error('Missing route fields in ' + file); }
      const path = prefix + suffix;
      if ((hidden.test(router) || hidden.test(options)) && /^\/kb\/(?:wiki\/)?paper(?:\/|$)/.test(path)) {
        routes.push(verb.toUpperCase() + ' ' + path);
      }
    }
  }
  return routes;
}
const paperOnly = hiddenPaperRoutes();
const backendRoutes = new Set([...generatedRoutes, ...paperOnly]);

function sourceFiles(dir: string): Array<string> {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { return name === 'test' ? [] : sourceFiles(path); }
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const legacyChatStore = join(repoRoot, 'frontend/src/kb/state/chats.ts');
const headlessChatRoutes = new Set([
  'POST /kb/chats/{chat_id}/messages', 'POST /kb/chats/{chat_id}/messages/{message_id}/stop',
  'POST /kb/chats/{chat_id}/messages/{message_id}/edit', 'POST /kb/chats/{chat_id}/messages/{message_id}/regenerate',
  'POST /kb/chats/{chat_id}/messages/{message_id}/resume',
]);
const legacyWikiFiles = new Set([
  join(repoRoot, 'frontend/src/kb/explore/ExploreResults.tsx'),
  join(repoRoot, 'frontend/src/kb/material/PaperReader.tsx'),
]);
const legacyList = 'GET /kb/wiki/pages';

/** Every generic bridge route for the desktop interface. The old store also supports a headless UI. */
const paper = sourceFiles(join(repoRoot, 'paper/src'));
const rendererFiles = [...sourceFiles(`${repoRoot}/frontend/src/kb`), ...paper];
const uiRoutes = new Set(rendererFiles.flatMap((file) => {
  const routes = routesIn(readFileSync(file, 'utf8'));
  if (legacyWikiFiles.has(file)) { return routes.filter((route) => route !== legacyList); }
  return file === legacyChatStore ? routes.filter((route) => !headlessChatRoutes.has(route)) : routes;
}));
// Paper calls get() and send() with an HTTP verb and path separately, including paths
// assembled across modules. Include only actual generic bridge calls in this policy test.
const calls = paperRequests(new Map(paper.map((file) => [file, readFileSync(file, 'utf8')])));
const contract = [...backendRoutes];
for (const route of contract) {
  if (callsRoute(calls, route, contract)) { uiRoutes.add(route); }
}

/** A concrete request path for a route template: a sample value per path parameter. */
const SAMPLE = new Map([['seg', '3'], ['engine', 'codex'], ['agent', 'hermes'], ['provider', 'soniox'],
  ['name', 'index'], ['block_id', 'st-1'], ['version', '2'], ['page', '1'], ['fact_id', '11'], ['night_id', '21'],
  ['collection', 'annotations'], ['figure_id', 'fig-2-3'], ['region', '0']]);

it('only lets a reader request a diagram of a known figure or indexed region without a payload', () => {
  const root = '/kb/materials/m1/figures/';
  const figure = root + 'fig-2-3';
  for (const part of ['', '/regions/0', '/regions/15']) {
    const path = figure + part + '/diagram';
    expect(validateBridgeRequest({ method: 'POST', path })).toBeNull();
    expect(validateBridgeRequest({ method: 'GET', path })).not.toBeNull();
    expect(validateBridgeRequest({ method: 'POST', path, body: { text: 'alternate page' } })).not.toBeNull();
  }
  for (const id of ['fig-0-1', 'fig-1-0', 'anything', 'fig-1-1/regions/-1', 'fig-1-1/regions/01',
    'fig-1-1/regions/name', 'fig-1-1/path', 'fig-1-1/regions/1/extra', 'fig-123456789-2']) {
    expect(validateBridgeRequest({ method: 'POST', path: root + id + '/diagram' }), id).not.toBeNull();
  }
});

it('allows only positive page numbers for paper images', () => {
  for (const n of ['x1', '-2', '0', '1/other']) {
    expect(validateBridgeRequest({ method: 'GET', path: '/kb/materials/m1/pages/' + n })).not.toBeNull();
  }
});
function instance(route: string) {
  const space = route.indexOf(' ');
  const path = route.slice(space + 1).replace('/kb/paper/tools/{item_id}', '/kb/paper/tools/ext-0123456789ab');
  if (route === 'POST /kb/me/recovery/reset') {
    return { method:'POST', path, body: {token:'2f'.repeat(16)} };
  }
  return { method: route.slice(0, space), path: path.replaceAll(/\{([^}]+)\}/g, (_, name: string) => SAMPLE.get(name) ?? 'x1') };
}

it('only accepts the explicit Me recovery action with a single opaque confirmation', () => {
  const path = '/kb/me/recovery/reset';
  const token = 'ab'.repeat(16);
  expect(validateBridgeRequest({method:'POST',path,body:{token}})).toBeNull();
  for (const body of [undefined, {}, {token:''}, {token:42}, {token,expected_revision:0}, {token:'x'.repeat(65)}]) {
    expect(validateBridgeRequest({method:'POST',path,body})).not.toBeNull();
  }
  for (const method of ['GET','PUT','PATCH','DELETE']) {
    expect(validateBridgeRequest({method,path,body:{token}})).not.toBeNull();
  }
  expect(validateBridgeRequest({method:'POST',path:path+'/all',body:{token}})).not.toBeNull();
});

it('allows the renderer to list answer frames and pin one frame through their typed routes', () => {
  const routes = [
    'GET /kb/chats/{chat_id}/answer-frames',
    'POST /kb/chats/{chat_id}/messages/{message_id}/frames/{frame_id}/pin',
  ];
  for (const route of routes) {
    expect(backendRoutes.has(route)).toBe(true);
    expect(validateBridgeRequest(instance(route))).toBeNull();
  }
});

it('opens only the read routes for frames already saved in a material', () => {
  const list = '/kb/materials/m1/saved-frames';
  const detail = `${list}/frm-4120-aa1122bb`;
  expect(validateBridgeRequest({ method: 'GET', path: list })).toBeNull();
  expect(validateBridgeRequest({ method: 'GET', path: detail })).toBeNull();
  expect(validateBridgeRequest({ method: 'GET', path: `${detail}/extra` })).not.toBeNull();
  expect(validateBridgeRequest({ method: 'POST', path: detail })).not.toBeNull();
});

describe('Electron IPC policy — /kb rules match the real backend routes (I1)', () => {
  it('keeps the full wiki list in the two legacy clients only and denies it in Electron', () => {
    for (const file of legacyWikiFiles) {
      expect(routesIn(readFileSync(file, 'utf8'))).toContain(legacyList);
    }
    expect(generatedRoutes.has(legacyList)).toBe(true);
    expect(callsRoute(calls, legacyList, contract)).toBe(false);
    expect(uiRoutes.has(legacyList)).toBe(false);
    expect(validateBridgeRequest(instance(legacyList))).not.toBeNull();
  });

  it('matches the Paper-only and account calls to mounted backend endpoints in both directions', () => {
    const requests = [...calls].filter((call) => /^\S+ \/kb\/(?:(?:wiki\/)?paper|accounts|agents\/[^/]+\/accounts)(?:\/|$)/.test(call));
    const unknown = requests.filter((call) => !contract.some((route) => callsRoute(new Set([call]), route, contract)));
    expect(unknown).toEqual([]);
    expect(paperOnly.length).toBeGreaterThan(0);
    expect(new Set(paperOnly).size).toBe(paperOnly.length);
    expect(paperOnly.filter((route) => !callsRoute(calls, route, contract))).toEqual([]);
  });

  it('limits the hidden Paper routes to reader marks and extension IDs of the right shape', () => {
    for (const collection of ['clips', 'annotations']) {
      const path = '/kb/paper/materials/m1/' + collection + '/mark';
      expect(validateBridgeRequest({ method: 'DELETE', path })).toBeNull();
      expect(validateBridgeRequest({ method: 'POST', path: path + '/restore' })).toBeNull();
    }
    for (const route of ['DELETE /kb/paper/materials/m1/other/mark', 'POST /kb/paper/materials/m1/clips/mark',
      'DELETE /kb/paper/tools/x1', 'DELETE /kb/paper/tools/ext-0123456789abc', 'POST /kb/paper/tools/ext-0123456789ag/undo']) {
      expect(validateBridgeRequest(instance(route)), route).not.toBeNull();
    }
  });

  it('allows only the account operations used by Paper, with bounded IDs and bodyless checks', () => {
    const accountRoutes = ['GET /kb/accounts', 'POST /kb/accounts', 'PATCH /kb/accounts/{id}',
      'DELETE /kb/accounts/{id}', 'POST /kb/accounts/{id}/check', 'PUT /kb/agents/{agent}/accounts',
      'DELETE /kb/agents/{agent}/accounts/{id}', 'PUT /kb/accounts/{id}/direct',
      'DELETE /kb/agents/{agent}/accounts/{id}/assignment', 'DELETE /kb/accounts/{id}/direct'];
    const registered = contract.filter((route) => /^\w+ \/kb\/(?:accounts|agents\/[^/]+\/accounts)(?:\/|$)/.test(route));
    expect(new Set(registered)).toEqual(new Set(accountRoutes));
    for (const route of accountRoutes) {
      expect(generatedRoutes.has(route), route).toBe(true);
      expect(callsRoute(calls, route, contract), route).toBe(true);
      expect(validateBridgeRequest(instance(route)), route).toBeNull();
    }
    for (const agent of ['codex', 'hermes', 'opencode']) {
      expect(validateBridgeRequest({ method: 'PUT', path: '/kb/agents/' + agent + '/accounts' })).toBeNull();
    }
    expect(validateBridgeRequest({ method: 'PATCH', path: '/kb/accounts/' + 'aB_-'.repeat(20) })).toBeNull();
    for (const route of ['GET /kb/accounts', 'DELETE /kb/accounts/a', 'POST /kb/accounts/a/check',
      'PUT /kb/accounts/a/direct', 'DELETE /kb/agents/hermes/accounts/a',
      'DELETE /kb/agents/codex/accounts/a/assignment', 'DELETE /kb/accounts/a/direct']) {
      expect(validateBridgeRequest({ ...instance(route), body: {} })).not.toBeNull();
    }
    for (const route of ['GET /kb/accounts/a', 'PUT /kb/accounts', 'DELETE /kb/accounts',
      'GET /kb/accounts/route/codex', 'GET /kb/accounts/route/opencode?provider=openai',
      'POST /kb/accounts/a', 'GET /kb/accounts/a/check', 'PATCH /kb/accounts/a/b',
      'POST /kb/accounts/a/check/extra', 'DELETE /kb/accounts/a.b', 'DELETE /kb/accounts/' + 'a'.repeat(81),
      'DELETE /kb/agents/claude_code/accounts/a', 'POST /kb/accounts/a/direct', 'PUT /kb/accounts/a.b/direct',
      'DELETE /kb/agents/hermes/accounts/a/assignment/extra', 'DELETE /kb/accounts/a.b/direct',
      'PUT /kb/agents/claude_code/accounts', 'POST /kb/agents/hermes/accounts']) {
      expect(validateBridgeRequest(instance(route)), route).not.toBeNull();
    }
  });

  it('retains the legacy client routes for headless use and excludes them from Electron', () => {
    const headless = new Set(routesIn(readFileSync(legacyChatStore, 'utf8')));
    for (const route of headlessChatRoutes) {
      expect(headless.has(route)).toBe(true);
      expect(backendRoutes.has(route)).toBe(true);
      expect(validateBridgeRequest(instance(route))).not.toBeNull();
    }
  });

  it('reads the backend route list and the routes the interface calls', () => {
    expect(backendRoutes.size).toBeGreaterThan(80);
    expect(uiRoutes.size).toBeGreaterThan(60);
  });

  it('the interface calls only routes the backend has, and the policy lets each of them through', () => {
    const unknown = [...uiRoutes].filter((r) => !backendRoutes.has(r));
    expect(unknown, 'routes the backend does not have').toEqual([]);
    const refused = [...uiRoutes].filter((r) => validateBridgeRequest(instance(r)) !== null);
    expect(refused, 'routes the interface calls but the policy refuses').toEqual([]);
  });

  it('no /kb rule is extra: each lets through a route the interface calls, none matches a route the backend lacks', () => {
    const called = [...uiRoutes].map(instance);
    const backend = [...backendRoutes].map(instance);
    const unused = kbRouteRules().filter((rule) => !called.some((c) => c.method === rule.method && rule.pattern.test(c.path)));
    expect(unused.map((r) => `${r.method} ${r.pattern.source}`), 'rules no screen uses').toEqual([]);
    const phantom = kbRouteRules().filter((rule) => !backend.some((b) => b.method === rule.method && rule.pattern.test(b.path)));
    expect(phantom.map((r) => `${r.method} ${r.pattern.source}`), 'rules for routes the backend lacks').toEqual([]);
  });

  it('backend routes the interface does not call stay refused (renderer reaches only what it uses)', () => {
    const notCalled = [...backendRoutes].filter((r) => !uiRoutes.has(r));
    const allowed = notCalled.filter((r) => validateBridgeRequest(instance(r)) === null);
    expect(allowed).toEqual([]);
  });

  it('the shared fake answers only real backend routes', () => {
    expect(FAKE_ROUTES.filter((r) => !backendRoutes.has(r))).toEqual([]);
  });
});

describe('Electron IPC policy — restored capabilities (F2)', () => {
  it('lets Codex, OpenCode and Claude Code sign out and the local speech model be deleted — nothing wider', () => {
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/agents/codex/logout' })).toBeNull();
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/agents/opencode/logout' })).toBeNull();
    // Migrated (N6 batch B5): Claude Code in SKAZ has its own sign-in (decision 14), so it signs out here.
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/agents/claude_code/logout' })).toBeNull();
    expect(validateBridgeRequest({ method: 'DELETE', path: '/kb/settings/speech/local-model' })).toBeNull();
    for (const [method, path] of [
      // Hermes signs out per provider (Accounts & keys v3).
      ['POST', '/kb/agents/hermes/logout'], ['GET', '/kb/agents/claude_code/logout'], ['GET', '/kb/agents/codex/logout'],
      ['DELETE', '/kb/settings/speech'], ['DELETE', '/kb/settings/speech/local-model/x'], ['POST', '/kb/settings/speech/local-model'],
      ['DELETE', '/kb/decisions'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — Accounts & keys v3', () => {
  it('lets the window follow a sign-in, add a named Hermes key and remove a whole provider — nothing wider', () => {
    for (const engine of ['codex', 'claude_code', 'hermes', 'opencode']) {
      expect(validateBridgeRequest({ method: 'GET', path: `/kb/agents/${engine}/sign-in` }), engine).toBeNull();
    }
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/agents/hermes/providers/openrouter/keys', body: { label: 'Team' } })).toBeNull();
    expect(validateBridgeRequest({ method: 'DELETE', path: '/kb/agents/hermes/providers/openrouter' })).toBeNull();
    for (const [method, path] of [
      ['POST', '/kb/agents/codex/sign-in'], ['GET', '/kb/agents/gemini/sign-in'],
      ['GET', '/kb/agents/hermes/providers/openrouter/keys'], ['POST', '/kb/agents/hermes/providers/Open Router/keys'],
      ['DELETE', '/kb/agents/hermes/providers/../x'], ['DELETE', '/kb/agents/hermes/providers/-x'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — activity log', () => {
  it('lets the activity log be read, and nothing else under /logs', () => {
    expect(validateBridgeRequest({ method: 'GET', path: '/logs' })).toBeNull();
    for (const [method, path] of [['POST', '/logs'], ['DELETE', '/logs'], ['GET', '/logs/1'], ['GET', '/logs/../settings']] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — exporting chosen items (0.3.1 F5)', () => {
  it('lets the chosen items be exported next to the whole-library export — nothing wider', () => {
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/export/items', body: { path: '/Users/me/Documents/Out', items: [{ type: 'page', id: 'p1' }] } })).toBeNull();
    for (const [method, path] of [
      ['GET', '/kb/export/items'], ['PUT', '/kb/export/items'], ['DELETE', '/kb/export/items'],
      ['POST', '/kb/export/items/x'], ['POST', '/kb/export/items/../target'], ['POST', '/kb/export/item'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — agents ask permission and questions (0.3.1 P)', () => {
  it('lets the user decide, undo and answer — one id segment, POST only', () => {
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/permissions/perm-1/decide', body: { decision: 'deny', reason: 'Not this page' } })).toBeNull();
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/permissions/perm-1/undo' })).toBeNull();
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/questions/q-1/answer', body: { option_index: 0 } })).toBeNull();
    for (const [method, path] of [
      ['GET', '/kb/permissions/perm-1/decide'], ['PUT', '/kb/permissions/perm-1/decide'], ['POST', '/kb/permissions/perm-1'],
      ['GET', '/kb/permissions'], ['POST', '/kb/permissions/perm-1/apply'], ['POST', '/kb/permissions/a/b/decide'],
      ['POST', '/kb/permissions/../chats/c1/decide'], ['DELETE', '/kb/permissions/perm-1/undo'],
      ['GET', '/kb/questions/q-1/answer'], ['POST', '/kb/questions/q-1'], ['POST', '/kb/questions/q-1/answer/x'],
      ['POST', '/kb/questions'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — web search the user approves (W-2)', () => {
  it('lets the user decide a query and see / revoke the chat\'s grant — one id segment, nothing wider', () => {
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/web-searches/web-1/decide', body: { decision: 'allow_chat' } })).toBeNull();
    expect(validateBridgeRequest({ method: 'GET', path: '/kb/chats/c1/web-search' })).toBeNull();
    expect(validateBridgeRequest({ method: 'DELETE', path: '/kb/chats/c1/web-search' })).toBeNull();
    for (const [method, path] of [
      ['GET', '/kb/web-searches/web-1/decide'], ['POST', '/kb/web-searches/web-1'], ['POST', '/kb/web-searches'],
      ['POST', '/kb/web-searches/a/b/decide'], ['POST', '/kb/web-searches/../chats/c1/decide'],
      ['POST', '/kb/chats/c1/web-search'], ['PUT', '/kb/chats/c1/web-search'], ['GET', '/kb/chats/a/b/web-search'],
      ['GET', '/kb/web-search'], ['POST', '/kb/web-searches/web-1/send'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — search rules (N7)', () => {
  it('lets Settings → Search and a chat\'s panel read and save the rules — one id segment, nothing wider', () => {
    expect(validateBridgeRequest({ method: 'GET', path: '/kb/settings/search' })).toBeNull();
    expect(validateBridgeRequest({ method: 'PUT', path: '/kb/settings/search', body: { never: ['pinterest.com'] } })).toBeNull();
    expect(validateBridgeRequest({ method: 'GET', path: '/kb/chats/c1/search-rules' })).toBeNull();
    expect(validateBridgeRequest({ method: 'PUT', path: '/kb/chats/c1/search-rules', body: { as_global: true } })).toBeNull();
    expect(validateBridgeRequest({ method: 'DELETE', path: '/kb/chats/c1/search-rules' })).toBeNull();
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/chats/c1/search-rules/everywhere-once' })).toBeNull();
    for (const [method, path] of [
      ['POST', '/kb/settings/search'], ['DELETE', '/kb/settings/search'], ['PUT', '/kb/settings/search/x'],
      ['POST', '/kb/chats/c1/search-rules'], ['GET', '/kb/chats/a/b/search-rules'],
      ['GET', '/kb/chats/c1/search-rules/everywhere-once'], ['POST', '/kb/chats/c1/search-rules/other'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — SKAZ skills (0.3.1 H)', () => {
  it('lets Settings → Skills read the list and switch a skill — one id segment, nothing wider', () => {
    expect(validateBridgeRequest({ method: 'GET', path: '/kb/settings/skills' })).toBeNull();
    expect(validateBridgeRequest({ method: 'PUT', path: '/kb/settings/skills/humanizer', body: { enabled: false } })).toBeNull();
    for (const [method, path] of [
      ['POST', '/kb/settings/skills'], ['PUT', '/kb/settings/skills'], ['DELETE', '/kb/settings/skills/humanizer'],
      ['GET', '/kb/settings/skills/humanizer'], ['POST', '/kb/settings/skills/humanizer'],
      ['PUT', '/kb/settings/skills/humanizer/file'], ['PUT', '/kb/settings/skills/../keys/soniox'],
      ['PUT', '/kb/settings/skills/%2e%2e'], ['PUT', '/kb/settings/skills/Humanizer'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — flashcards and tests (0.3.1 S)', () => {
  it('lets a block be read, moved, graded, answered and saved, and a deck page be studied — one id segment', () => {
    for (const [method, path] of [
      ['GET', '/kb/study/st-1a2b'], ['PATCH', '/kb/study/st-1a2b'], ['POST', '/kb/study/st-1a2b/grade'],
      ['POST', '/kb/study/st-1a2b/mark'], ['POST', '/kb/study/st-1a2b/answer'], ['POST', '/kb/study/st-1a2b/check-open'],
      ['POST', '/kb/study/st-1a2b/pass'], ['POST', '/kb/study/st-1a2b/recheck'], ['POST', '/kb/study/st-1a2b/count'],
      ['POST', '/kb/study/st-1a2b/finish'], ['POST', '/kb/study/st-1a2b/retake'], ['POST', '/kb/study/st-1a2b/save'],
      ['GET', '/kb/study/decks/pg-1'], ['POST', '/kb/study/decks/pg-1/marks'], ['POST', '/kb/study/decks/pg-1/study'],
      ['GET', '/kb/study/settings'], ['PATCH', '/kb/study/settings'],
      ['GET', '/kb/study/unclear'], ['POST', '/kb/study/unclear/clear'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).toBeNull();
    }
    for (const [method, path] of [
      ['DELETE', '/kb/study/st-1a2b'], ['POST', '/kb/study/st-1a2b'], ['GET', '/kb/study/st-1a2b/grade'],
      ['POST', '/kb/study/st-1a2b/delete'], ['POST', '/kb/study/a/b/grade'], ['POST', '/kb/study/../chats/c1/grade'],
      ['POST', '/kb/study/x/grade'], ['PATCH', '/kb/study/decks/pg-1'], ['DELETE', '/kb/study/decks/pg-1'],
      ['POST', '/kb/study/decks/pg-1/save'], ['POST', '/kb/study'], ['GET', '/kb/study'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — «Я» (Me, N6)', () => {
  it('lets Settings → Me and the chat chip reach exactly the contract routes', () => {
    for (const [method, path] of [
      ['GET', '/kb/me'], ['PUT', '/kb/me'], ['POST', '/kb/me/skills'],
      ['GET', '/kb/me/skills/profile'], ['PUT', '/kb/me/skills/how-to-work'], ['DELETE', '/kb/me/skills/my-sources-2'],
      ['GET', '/kb/me/skills/search/versions'], ['POST', '/kb/me/skills/profile/versions/12/restore'],
      ['POST', '/kb/me/edits/me_edit-1a2b/undo'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).toBeNull();
    }
    expect(validateBridgeRequest({ method: 'PUT', path: '/kb/me/skills/profile', body: { text: 'x'.repeat(2200) } })).toBeNull();
  });

  it('refuses neighbours: other methods, list-wide deletes, uppercase or multi-segment ids, non-digit versions', () => {
    for (const [method, path] of [
      ['DELETE', '/kb/me'], ['POST', '/kb/me'], ['PATCH', '/kb/me'], ['GET', '/kb/me/skills'], ['DELETE', '/kb/me/skills'],
      ['POST', '/kb/me/skills/profile'], ['PATCH', '/kb/me/skills/profile'], ['GET', '/kb/me/skills/Profile'],
      ['GET', '/kb/me/skills/a/b'], ['GET', '/kb/me/skills/../keys'], ['PUT', '/kb/me/skills/%2e%2e'],
      ['GET', '/kb/me/skills/profile/versions/3'], ['POST', '/kb/me/skills/profile/versions/x/restore'],
      ['POST', '/kb/me/skills/profile/versions'], ['GET', '/kb/me/skills/profile/versions/3/restore'],
      ['GET', '/kb/me/edits/e1/undo'], ['POST', '/kb/me/edits/e1'], ['POST', '/kb/me/edits/E1/undo'],
      ['POST', '/kb/me/edits/a/b/undo'], ['POST', `/kb/me/edits/${'e'.repeat(65)}/undo`],
      ['GET', `/kb/me/skills/${'s'.repeat(49)}`], ['GET', '/kb/me/export'], ['GET', '/kb/me/text'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });

  it('every «Я» route of the contract is a generated backend route', () => {
    // Migrated from the pre-merge stand-in list (N6 batch B5): types.gen.ts now carries /kb/me, so the
    // contract routes (N6-ME-API.md) must all be real backend routes.
    for (const route of [
      'GET /kb/me', 'PUT /kb/me', 'GET /kb/me/skills/{skill_id}', 'PUT /kb/me/skills/{skill_id}', 'DELETE /kb/me/skills/{skill_id}',
      'POST /kb/me/skills', 'GET /kb/me/skills/{skill_id}/versions', 'POST /kb/me/skills/{skill_id}/versions/{version}/restore',
      'POST /kb/me/edits/{edit_id}/undo',
    ]) {
      expect(backendRoutes.has(route), route).toBe(true);
    }
  });
});

describe('Electron IPC policy — agent updates (U1)', () => {
  it('lets the update offer, its switch, Check for updates and the per-agent buttons through — nothing wider', () => {
    const allowed: Array<[string, string]> = [
      ['GET', '/kb/agents/updates'], ['PUT', '/kb/agents/updates/settings'],
      ['POST', '/kb/agents/updates/check-now'], ['POST', '/kb/agents/updates/seen'],
      ['POST', '/kb/agents/codex/update'], ['POST', '/kb/agents/claude_code/update/cancel'],
      ['POST', '/kb/agents/hermes/update/skip'], ['POST', '/kb/agents/opencode/update/rollback'],
    ];
    for (const [method, path] of allowed) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).toBeNull();
    }
    const refused: Array<[string, string]> = [
      ['POST', '/kb/agents/gemini/update'], ['GET', '/kb/agents/codex/update'], ['POST', '/kb/agents/codex/update/run'],
      ['POST', '/kb/agents/updates'], ['DELETE', '/kb/agents/updates'], ['GET', '/kb/agents/updates/settings'],
      ['POST', '/kb/agents/updates/check'], ['POST', '/kb/agents/codex/update/../install'],
    ];
    for (const [method, path] of refused) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — «Fix in wiki» (P2)', () => {
  it('lets the user apply one proposed fix of one answer — one id segment each, nothing wider', () => {
    expect(validateBridgeRequest({ method: 'POST', path: '/kb/chats/c1/messages/m1/wiki-fixes/fix-1/apply' })).toBeNull();
    for (const [method, path] of [
      ['GET', '/kb/chats/c1/messages/m1/wiki-fixes/fix-1/apply'], ['POST', '/kb/chats/c1/messages/m1/wiki-fixes/fix-1'],
      ['POST', '/kb/chats/c1/messages/m1/wiki-fixes/a/b/apply'], ['POST', '/kb/chats/c1/messages/m1/wiki-fixes/../apply/x'],
      ['DELETE', '/kb/chats/c1/messages/m1/wiki-fixes/fix-1/apply'], ['POST', '/kb/chats/c1/wiki-fixes/fix-1/apply'],
    ] as const) {
      expect(validateBridgeRequest({ method, path }), `${method} ${path}`).not.toBeNull();
    }
  });
});

describe('Electron IPC policy — visual admission', () => {
  it('allows the exact preflight route with the same bounded body as a chat send', () => {
    const path = '/kb/chats/visual-preflight';
    const text = 'x'.repeat(100_000);
    expect(validateBridgeRequest({ method: 'POST', path, body: { text } })).toBeNull();
    expect(validateBridgeRequest({ method: 'POST', path, body: { text: text.repeat(10) } }))
      .toMatch(/too large/);
    expect(validateBridgeRequest({ method: 'PUT', path })).toMatch(/not allowed/);
    expect(validateBridgeRequest({ method: 'POST', path: `${path}/extra` })).toMatch(/not allowed/);
  });
});

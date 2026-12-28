import { expect, it, vi } from 'vitest';
import { toolSources } from '../../../electron/toolSources';
import { readBbSkill, readBbSkills } from '../../../electron/bb/skills';
import { createProductBbCapabilities } from '../../../electron/bb/productCapabilities';
import { toolSetup } from '../../../paper/src/composer/ToolSetup';
import { fake } from './fakes';

vi.mock('../../../paper/src/core', () => ({ go: vi.fn() }));
vi.mock('../../../electron/bb/artifacts', () => ({ saveMcpFile: vi.fn(), saveWorkspaceArtifact: vi.fn() }));

it('puts the check warning in the native dialog before the skill can be added', async () => {
  const source = 'https://guide.example.test/SKILL.md';
  const warning = 'Look at this before installing. SKILL.md, line 9: fixture warning.';
  const confirm = vi.fn(async (_message: string, _detail: string, _action: string) => true);
  const consent = { owner: 1, confirm, chooseSkill: async () => null };
  const post = vi.fn(async () => ({ ok: true as const, status: 200, data: {
    name:'Agenda', kind:'skill', id:'ext-fixture', active:true, check_id:'fixture',
    recipient:source, warning,
  } }));
  const tools = toolSources(post);
  expect((await tools.check(consent, 'skill', source)).ok).toBe(true);
  expect((await tools.connect(consent, 'fixture')).ok).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(confirm.mock.calls[1]?.[1], 'NATIVE_SKILL_WARNING before installation').toContain(warning);
});

it('gives one selectable slash command for one native command identity', async () => {
  const catalogue = [
    { id:'provider-a', name:'summary', scope:'provider-project', description:'Project summary', providers:['codex'] },
    { id:'plugin-b', name:'summary', scope:'plugin', description:'Library summary', providers:['codex'] },
  ];
  const sdk = {
    skills:{ list:vi.fn().mockResolvedValue({ skills:catalogue }), listFiles:vi.fn(), getContent:vi.fn() },
    projects:{ commands:vi.fn().mockResolvedValue({ commands:[{ source:'skill', name:'/summary' }] }) },
  };
  const binding = { projectId:'project', environmentId:null, providerId:'codex' };
  const policy = { isHumanizerEnabled:vi.fn(), setHumanizerEnabled:vi.fn() };
  const rows = await readBbSkills(sdk, binding, policy);
  expect(rows.map(r => r.id)).toEqual(['provider-a', 'plugin-b']);
  expect(rows.filter(r => r.command === '/summary').map(r => r.id), 'NATIVE_COMMAND leaders for one command').toHaveLength(1);
});

it('opens a listed native Markdown file with an ordinary Russian name', async () => {
  const filename = 'Итог встречи.md';
  const sdk = {
    skills:{
      list:vi.fn().mockResolvedValue({ skills:[{
        id:'summary', name:'Summary', filePath:`/fixture/skills/${filename}`,
        scope:'provider-project', providers:['codex'],
      }] }),
      listFiles:vi.fn().mockResolvedValue({ files:[filename] }),
      getContent:vi.fn().mockResolvedValue({ content:'Сделай краткое резюме.' }),
    },
    projects:{ commands:vi.fn() },
  };
  await expect(readBbSkill(sdk, { projectId:'project', environmentId:null, providerId:'codex' }, 'summary'))
    .resolves.toBe('Сделай краткое резюме.');
});

it('does not offer to install MCP while the user is editing an article or glossary', () => {
  expect([
    toolSetup('Add an article about MCP to my library'),
    toolSetup('Включи MCP в список сокращений для отчёта'),
  ], 'COMPOSER_SETUP_HINT').toEqual([null, null]);
});

it('measures a long chat when one setup decision changes', async () => {
  const chatId = 'chat-fixture';
  const product = `/kb/internal/bb/product/${chatId}`;
  const history = Array.from({ length:500 }, (_, i) => ({
    id:`history-${i}`, title:'Connect an app', detail:`https://notes.example.test/${i}/mcp`,
    kind:'mcp_connect', status:'allowed', effect:'applied', decisions:[],
    setup:{ verified:false, local:false }, undoable:false,
  }));
  const pending = { ...history[0], id:'pending', status:'pending', effect:null, decisions:['allow','deny'] };
  const thread = { id:'thread', projectId:'project', providerId:'codex', archivedAt:null,
    visibility:'visible', deletedAt:null };
  const session = { hostId:'host', libraryId:'library', projectId:thread.projectId,
    client:{ threads:{ get:vi.fn().mockResolvedValue(thread) } } };
  const binding = { chat_id:chatId, project_id:thread.projectId, thread_id:thread.id, provider_id:thread.providerId,
    host_id:session.hostId, library_id:session.libraryId, archived_at_ms:null };
  const sizes: Array<number> = [];
  const request = vi.fn().mockImplementation(async (method: string, path: string) => {
    if (path.endsWith('/bindings/' + chatId)) { return binding; }
    if (method === 'POST') { pending.status = 'allowed'; pending.decisions = []; return {}; }
    const query = new URL(path, 'http://x').searchParams;
    const offset = Number(query.get('offset') ?? 0);
    const rows = [pending, ...history];
    const page = query.has('since') ? { cursor:8, partial:true, interactions:[pending] }
      : { ...(!offset && { cursor:7 }), interactions:rows.slice(offset, offset + 100),
        ...(offset + 100 < rows.length && { nextOffset:offset + 100 }) };
    sizes.push(new TextEncoder().encode(JSON.stringify(page)).length);
    return page;
  });
  const getSession = vi.fn().mockReturnValue(session);
  const call = createProductBbCapabilities({ bootstrap:{ getSession }, backend:{ request } });
  const started = performance.now();
  const before = await call({ op:'product.list', chatId });
  await call({ op:'product.decide', chatId, interactionId:'pending', decision:'allow' });
  const { cursor: since } = fake<{ cursor?: number }>(before);
  const after = await call({ op:'product.list', chatId, ...(since !== undefined && { since }) });
  const summary = (reply: typeof before) => reply.kind === 'product' ? reply.interactions.length : null;
  expect([summary(before), summary(after)]).toEqual([501, 1]);
  expect(request.mock.calls.filter(([method, path]) => method === 'POST' && path === `${product}/pending/decide`)).toHaveLength(1);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const elapsed = (performance.now() - started).toFixed(2);
  const bounds = request.mock.calls.filter(([method, path]) => method === 'GET' && String(path).includes('/bindings/')).length;
  const sdkReads = session.client.threads.get.mock.calls.length;
  expect(sizes.length,
    `DECISIONS_RELOAD pages=${sizes.length} body_utf8=${total} binding=${bounds} sdk_thread=${sdkReads} total_ms=${elapsed}`,
  ).toBeLessThanOrEqual(7);
});

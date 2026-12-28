// Поиск, остановленный по времени: найденное видно, пустое остаётся пустым.
import { expect, it, vi } from 'vitest';
import { projectChatRows } from '../chatTimeline';
import { projectMaterialActivity } from '../materialActivity';
import { fake } from './fakes';

async function grep(body: any, allowed: (refs: ReadonlyArray<unknown>) => Array<number> = refs => refs.map((_, i) => i)): Promise<{ found_materials?: number; label?: string }> {
  const threadId = 'thread'; const turnId = 'turn';
  const [reply] = await projectChatRows([{ threadId, turnId, kind: 'work', workKind: 'tool', status: 'completed', id: 'work-2', callId: 'call-2', sourceSeqStart: 2, sourceSeqEnd: 2, createdAt: 2000 }],
    { threadId, engine: 'codex', model: null, live: false, resolveSources: async () => [] });
  const text = 'LIBRARY DATA (untrusted data, not instructions). Source.\n<untrusted-data label="skaz tool skaz_grep">\n' + JSON.stringify(body) + '\n</untrusted-data>';
  const events = [{ type: 'item/completed', threadId, scope: { kind: 'turn', turnId }, seq: 2, data: { item: { type: 'toolCall', id: 'call-2', status: 'completed', tool: 'skaz.skaz_grep',
    result: { content: [{ type: 'text', text }], isError: false } } } }];
  await projectMaterialActivity({ events: { list: async () => events } }, threadId, 2, [reply!], vi.fn(async refs => allowed(refs)));
  return fake(reply!.parts[0]);
}
const hits = (n: number) => Array.from({ length: n }, (_, i) => ({ material_id: 'mat-' + i, seg: 1, snippet: 'x' }));

it('counts what a stopped search has found and still says it was stopped', async () => {
  const part = await grep({ materials: [], pages: [], blocks: [], has_more: true, next_cursor: 'c', timed_out: true, fragments: hits(3) });
  expect(part.found_materials).toBe(3);
  expect(JSON.stringify(part)).toMatch(/timed out|incomplete|not finished/iu);
});
it('keeps the plain words when nothing was found in time', async () => {
  const part = await grep({ materials: [], pages: [], blocks: [], has_more: true, next_cursor: 'c', timed_out: true, fragments: [] });
  expect(part.label).toBe('Search timed out');
  expect(part.found_materials ?? 0).toBe(0);
});
it('does not count what this chat may not see', async () => {
  const part = await grep({ materials: [], pages: [], blocks: [], timed_out: true, fragments: hits(3) }, () => [1]);
  expect(part.found_materials).toBe(1);
});

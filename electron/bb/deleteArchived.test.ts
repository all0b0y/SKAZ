import { describe, expect, it, vi } from 'vitest';
import { createBbArchivedDeletion } from './deleteArchived';

const row = { chat_id: 'chat', thread_id: 'thread', provider_id: 'codex', host_id: 'host', project_id: 'project',
  library_id: 'lib', archived_at_ms: 1 };
const native = { id: 'thread', projectId: 'project', providerId: 'codex', archivedAt: 1234 };
function setup(pending = [row]) {
  const get = vi.fn().mockResolvedValue(native);
  const archive = vi.fn().mockResolvedValue(undefined);
  const remove = vi.fn().mockResolvedValue(undefined);
  const routes: Array<string> = [];
  const request = vi.fn().mockImplementation((_method: string, route: string) => {
    routes.push(route);
    if (route.endsWith('bindings/chat')) { return row; }
    return route.endsWith('/deletions') ? pending : undefined;
  });
  const session = { projectId: 'project', libraryId: 'lib', hostId: 'host', client: { threads: { get, archive, delete: remove } } };
  return { get, archive, remove, routes, service: createBbArchivedDeletion({ getSession: () => session }, { request }) };
}
describe('permanent deletion', () => {
  it('accepts a new click on a pending SKAZ archive and verifies the engine archive before deletion', async () => {
    const { service, get, archive, remove, routes } = setup();
    get.mockResolvedValueOnce({ ...native, archivedAt: null });
    expect(await service.remove('chat')).toEqual({ kind: 'done' });
    expect(archive).toHaveBeenCalledExactlyOnceWith({ threadId: 'thread' });
    expect(get).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledExactlyOnceWith({ threadId: 'thread', childThreadsConfirmed: false });
    expect(routes.at(-1)).toMatch(/deletions\/finish$/);
  });
  it.each(['offline', 'identity', 'archive', 'unconfirmed'])('releases the pending deletion before delete on %s', async reason => {
    const { service, get, archive, remove, routes } = setup();
    get.mockResolvedValue({ ...native, archivedAt: null });
    if (reason === 'offline') { get.mockRejectedValueOnce(new Error('offline')); }
    if (reason === 'identity') { get.mockResolvedValueOnce({ ...native, projectId: 'not ours' }); }
    if (reason === 'archive') { archive.mockRejectedValueOnce({ status: 404 }); }
    expect((await service.remove('chat')).kind).toBe('error');
    expect(remove).not.toHaveBeenCalled();
    expect(routes.at(-1)).toMatch(/deletions\/cancel$/);
    if (reason === 'identity') { expect(archive).not.toHaveBeenCalled(); }
  });
  it('opening Archive never archives an engine thread or repeats a pending deletion', async () => {
    const { service, get, archive, remove } = setup();
    get.mockResolvedValue({ ...native, archivedAt: null });
    await service.reconcile();
    expect(archive).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
  it('always protects child threads and commits only after the native acknowledges the deletion', async () => {
    const { service, routes, remove } = setup();
    expect(await service.remove('chat')).toEqual({ kind: 'done' });
    expect(remove).toHaveBeenCalledExactlyOnceWith({ threadId: 'thread', childThreadsConfirmed: false });
    expect(routes).toEqual(['/kb/internal/bb/bindings/chat', '/kb/internal/bb/deletions/prepare', '/kb/internal/bb/deletions/finish']);
  });
  it('keeps the archive readable when another pending thread cannot be verified', async () => {
    const { service, get, remove, routes } = setup([row, { ...row, chat_id: 'other', thread_id: 'second' }]);
    get.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ ...native, id: 'second', deletedAt: 5777 });
    await service.reconcile();
    expect(routes).toEqual(['/kb/internal/bb/deletions', '/kb/internal/bb/deletions/finish']);
    expect(remove).not.toHaveBeenCalled();
  });
  it('never issues a second native deletion while reconciling an ambiguous outcome', async () => {
    const { service, routes, remove, get } = setup();
    remove.mockRejectedValue(new Error('connection closed'));
    expect((await service.remove('chat')).kind).toBe('error');
    await service.reconcile();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(routes.includes('/kb/internal/bb/deletions/finish')).toBe(false);
    get.mockResolvedValue({ ...native, deletedAt: 5777 });
    await service.reconcile();
    expect(routes.includes('/kb/internal/bb/deletions/finish')).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

it('PR-01 deletes confirmed archived segments from the latest to the original session, without touching ordinary forks', async () => {
  const child = { ...row, chat_id: 'child', thread_id: 'second', continuation: true, parent_chat_id: row.chat_id,
    expected_parent_scope_revision: '1', scope: { kind: 'all' } };
  const parent = { ...row, scope_revision: '1', scope: { kind: 'all' }, continuation_leaf_id: child.chat_id,
    continuation: false, parent_chat_id: 'normal-fork-parent' };
  const request = vi.fn().mockImplementation((_method: string, path: string) =>
    path.endsWith('bindings/child') ? child : path.endsWith('bindings/chat') ? parent : undefined);
  const remove = vi.fn().mockResolvedValue(undefined);
  const get = vi.fn().mockImplementation(({threadId}: {threadId:string}) => ({ ...native, id: threadId }));
  const session = { projectId: 'project', libraryId: 'lib', hostId: 'host', client: { threads: { get, archive: vi.fn(), delete: remove } } };
  const service = createBbArchivedDeletion({ getSession: () => session }, { request });
  expect(await service.remove('chat')).toMatchObject({ kind: 'error' });
  expect(remove).not.toHaveBeenCalled();
  expect(await service.remove('child')).toEqual({ kind: 'done', chainIds: ['chat','child'] });
  expect(remove).toHaveBeenNthCalledWith(1, { threadId: 'second', childThreadsConfirmed: false });
  expect(remove).toHaveBeenNthCalledWith(2, { threadId: 'thread', childThreadsConfirmed: false });
  expect(request).not.toHaveBeenCalledWith('GET','/kb/internal/bb/bindings/normal-fork-parent');
});

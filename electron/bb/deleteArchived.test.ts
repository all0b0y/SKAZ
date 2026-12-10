import { describe, expect, it, vi } from 'vitest';
import { createBbArchivedDeletion } from './deleteArchived';

const row = { chat_id: 'chat', thread_id: 'thread', provider_id: 'codex', host_id: 'host', project_id: 'project',
  library_id: 'lib', archived_at_ms: 1234 };
const native = { id: 'thread', projectId: 'project', providerId: 'codex', archivedAt: 1234 };
function setup(pending = [row]) {
  const get = vi.fn().mockResolvedValue(native);
  const remove = vi.fn().mockResolvedValue(undefined);
  const routes: Array<string> = [];
  const request = vi.fn().mockImplementation((_method: string, route: string) => {
    routes.push(route);
    if (route.endsWith('bindings/chat')) { return row; }
    return route.endsWith('/deletions') ? pending : undefined;
  });
  const session = { projectId: 'project', libraryId: 'lib', hostId: 'host', client: { threads: { get, delete: remove } } };
  return { get, remove, routes, service: createBbArchivedDeletion({ getSession: () => session }, { request }) };
}
describe('permanent deletion', () => {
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

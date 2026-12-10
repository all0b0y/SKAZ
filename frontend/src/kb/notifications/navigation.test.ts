import { describe, expect, it, vi } from 'vitest';
import type { BridgeRequest } from '../../api/bridge';
import type { KbFunnelRun, KbWeeklyCheck } from '../../api/kb/types.gen';
import { contractFixtures } from '../api/fake/fixtures';
import { createServices } from '../state/context';
import { createFakeBridge } from '../test/fakeBridge';
import { NAVIGATION_ACTIONS, runNavigation } from './navigation';

function services(reply: (req: BridgeRequest) => Promise<KbWeeklyCheck | KbFunnelRun>) {
  const { bridge, requestMock } = createFakeBridge();
  requestMock.mockImplementation(async (req) => ({ ok: true, status: 200, data: await reply(req) }));
  const svc = createServices(bridge, null, { capture: null });
  svc.ui.setState({ docExpanded: true });
  const set = vi.spyOn(svc.prefs.getState(), 'set');
  vi.spyOn(svc.client, 'call');
  const ui = svc.ui.getState();
  vi.spyOn(ui, 'showCenter');
  return { set, client: svc.client, ui, svc };
}

describe('navigation buttons of notifications (0.4.0 B2, B6)', () => {
  it('lists every navigation action the backend sends', () => {
    expect([...NAVIGATION_ACTIONS].sort()).toEqual(['check_novelty', 'open_explore', 'review_updates', 'view_check']);
  });

  it('Open in Explore and View check open Explore; Review source updates opens All materials; nothing is resolved', async () => {
    const s = services(async () => { throw new Error('no call expected'); });
    expect(await runNavigation(s.svc, { payload: {} }, 'open_explore')).toEqual({ ok: true });
    expect(s.set).toHaveBeenLastCalledWith({ section: 'explore', sideOpen: true });
    await runNavigation(s.svc, { payload: { job_id: 'job-1' } }, 'view_check');
    expect(s.set).toHaveBeenLastCalledWith({ section: 'explore', sideOpen: true });
    await runNavigation(s.svc, { payload: {} }, 'review_updates');
    expect(s.set).toHaveBeenLastCalledWith({ section: 'materials', sideOpen: true });
    expect(s.client.call).not.toHaveBeenCalled();
  });

  it('Check novelty starts one run over the waiting candidates, on this click only', async () => {
    const s = services(async ({ method, path }) => {
      if (method === 'GET' && path === '/kb/freshness/weekly-checks/job-1') {
        return { ...contractFixtures.KbWeeklyCheck, candidate_ids: ['cand-1', 'cand-2'] };
      }
      if (method === 'POST' && path === '/kb/explore/runs') { return { ...contractFixtures.KbFunnelRun, id: 'run-9' }; }
      throw new Error(`${method} ${path}`);
    });
    expect(await runNavigation(s.svc, { payload: { job_id: 'job-1' } }, 'check_novelty')).toEqual({ ok: true });
    expect(s.client.call).toHaveBeenCalledWith('POST /kb/explore/runs', { body: { candidate_ids: ['cand-1', 'cand-2'], channels: [] } });
    expect(s.set).toHaveBeenLastCalledWith({ section: 'explore', sideOpen: true });
  });

  it('says so when nothing waits any more or the check is gone, and starts nothing', async () => {
    const empty = services(async () => ({ ...contractFixtures.KbWeeklyCheck, candidate_ids: [] }));
    expect(await runNavigation(empty.svc, { payload: { job_id: 'job-1' } }, 'check_novelty'))
      .toEqual({ ok: false, error: 'No candidates are waiting any more.' });
    expect(empty.client.call).toHaveBeenCalledTimes(1);
    const gone = services(async () => { throw new Error('This check wasn’t found.'); });
    expect(await runNavigation(gone.svc, { payload: { job_id: 'job-1' } }, 'check_novelty'))
      .toEqual({ ok: false, error: 'This check wasn’t found.' });
    expect(await runNavigation(gone.svc, { payload: {} }, 'check_novelty'))
      .toEqual({ ok: false, error: 'This check is no longer available.' });
  });

  it('Review source updates shows All materials in the centre (R3-14)', async () => {
    const s = services(async () => { throw new Error('no call expected'); });
    await runNavigation(s.svc, { payload: {} }, 'review_updates');
    expect(s.ui.showCenter).toHaveBeenCalledWith('materials');
  });
});

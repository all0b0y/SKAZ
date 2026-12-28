import { afterEach, expect, it, vi } from 'vitest';
import { readRequestFailure } from '../../../electron/requestFailure';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each(['duplicate_entry','stale_revision','restore_scope_conflict'])('carries %s from HTTP through the bridge to RequestError', async code => {
  const response = Response.json({detail:'Localized message',code},{status:409});
  const failed = {ok:false, status:response.status, ...await readRequestFailure(response)};
  vi.stubGlobal('skaz',{request:vi.fn().mockResolvedValue(failed)});
  const {send,RequestError} = await import('../shared/network');
  const attempt = send('PATCH','/kb/me/entries/fixture',{expected_revision:42, enabled:false});
  await expect(attempt).rejects.toBeInstanceOf(RequestError);
  await expect(attempt).rejects.toMatchObject({status:409,code,message:'Localized message'});
});

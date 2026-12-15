import { describe, expect, it } from 'vitest';
import { validateBridgeRequest } from './ipcPolicy';

describe('Paper selection and tool removal', () => {
  const selection = '/kb/wiki/paper/selection';
  const base = '/kb/paper/tools/';
  const source = base + 'ext-0123456789ab';

  it('only reads the compact selection list', () => {
    expect(validateBridgeRequest({method:'GET', path:selection})).toBeNull();
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      expect(validateBridgeRequest({method, path:selection})).not.toBeNull();
    }
  });

  it('allows removal and undo only on an external tool ID', () => {
    expect(validateBridgeRequest({method:'DELETE', path:source})).toBeNull();
    expect(validateBridgeRequest({method:'POST', path:source + '/undo', body:{undo_id:'A'.repeat(32)}})).toBeNull();
    for (const path of [base, base + 'humanizer', base + 'ext-abc', source + 'c', source + '/extra']) {
      expect(validateBridgeRequest({method:'DELETE', path})).not.toBeNull();
      expect(validateBridgeRequest({method:'POST', path:path + '/undo'})).not.toBeNull();
    }
    expect(validateBridgeRequest({method:'POST', path:source})).not.toBeNull();
    expect(validateBridgeRequest({method:'GET', path:source})).not.toBeNull();
    expect(validateBridgeRequest({method:'DELETE', path:source + '/undo'})).not.toBeNull();
  });
});

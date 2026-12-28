import { describe, expect, it } from 'vitest';
import { validateBridgeRequest } from './ipcPolicy';

describe('Paper selection and tool removal', () => {
  const selection = '/kb/wiki/paper/selection';
  const base = '/kb/paper/tools/';
  const source = base + 'ext-0123456789ab';

  it('reads one numbered page again only on an explicit request', () => {
    const page = '/kb/materials/mat-example/pages/73/read';
    expect(validateBridgeRequest({method:'POST', path:page})).toBeNull();
    expect(validateBridgeRequest({method:'GET', path:page})).not.toBeNull();
    expect(validateBridgeRequest({method:'POST', path:page, body:{}})).not.toBeNull();
    for (const id of ['0', '-1', '1.5', '7/3', '73/read']) {
      expect(validateBridgeRequest({method:'POST', path:page.replace('73', id)})).not.toBeNull();
    }
  });

  it.each(['materials', 'explore/findings'])('limits publication edits to a single %s ID', (area) => {
    const path = `/kb/${area}/record-1/publication`;
    expect(validateBridgeRequest({method:'PUT', path, body:{year:2024}})).toBeNull();
    expect(validateBridgeRequest({method:'PUT', path, body:{none:true}})).toBeNull();
    for (const method of ['POST', 'DELETE', 'PATCH']) {
      expect(validateBridgeRequest({method, path})).not.toBeNull();
    }
    for (const id of ['', 'a/b', 'a.b', 'x'.repeat(129)]) {
      expect(validateBridgeRequest({method:'PUT', path:path.replace('record-1', id)})).not.toBeNull();
    }
    expect(validateBridgeRequest({method:'PUT', path:path + '/extra'})).not.toBeNull();
  });

  it('bounds the group preview and confirmation to an exact route and revision', () => {
    const base = '/kb/paper/materials/delete-';
    const ids = Array.from({length:5000}, (_,i)=>'mat-'+i+'x'.repeat(120));
    const revision = 'd'.repeat(64);
    for (const op of ['preview','confirm']) {
      const path=base+op;
      const body=op==='preview'?{ids}:{ids,revision};
      expect(validateBridgeRequest({method:'POST',path,body})).toBeNull();
      expect(validateBridgeRequest({method:'GET',path,body})).not.toBeNull();
      expect(validateBridgeRequest({method:'POST',path:path+'/extra',body})).not.toBeNull();
      expect(validateBridgeRequest({method:'POST',path,body:{...body,ids:[...ids,'too-many']}})).not.toBeNull();
      expect(validateBridgeRequest({method:'POST',path,body:{...body,ids:['']}})).not.toBeNull();
    }
    expect(validateBridgeRequest({method:'POST',path:base+'confirm',body:{ids}})).not.toBeNull();
    expect(validateBridgeRequest({method:'POST',path:base+'preview',body:{ids,revision}})).not.toBeNull();
    expect(validateBridgeRequest({method:'POST',path:'/kb/paper/materials/duplicate',body:{ids}})).not.toBeNull();
  });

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

it('only restores a recently deleted wiki page by its recovery id', () => {
  const base = '/kb/wiki/recently-deleted';
  const path = base + '/' + 'a'.repeat(32) + '/restore';
  expect(validateBridgeRequest({ method:'GET', path:base })).toBeNull();
  expect(validateBridgeRequest({ method:'POST', path })).toBeNull();
  expect(validateBridgeRequest({ method:'POST', path, body:{} })).not.toBeNull();
  expect(validateBridgeRequest({ method:'GET', path })).not.toBeNull();
  expect(validateBridgeRequest({ method:'POST', path:base + '/abc/restore' })).not.toBeNull();
});

it('lets Wiki list pages to check and apply a choice to one page', () => {
  const base = '/kb/wiki/check';
  const path = base + '/pg-123';
  expect(validateBridgeRequest({method:'GET',path:base})).toBeNull();
  expect(validateBridgeRequest({method:'POST',path,body:{choice:'keep',revision:'d'.repeat(64)}})).toBeNull();
  expect(validateBridgeRequest({method:'POST',path:path+'/other'})).not.toBeNull();
  expect(validateBridgeRequest({method:'DELETE',path})).not.toBeNull();
});

it('restricts page merges and their undo to the intended POST routes', () => {
  const path = '/kb/wiki/pages/pg-1/merge';
  const undo = '/kb/wiki/merges/' + 'b'.repeat(32) + '/undo';
  expect(validateBridgeRequest({method:'POST',path,body:{into_id:'pg-2'}})).toBeNull();
  expect(validateBridgeRequest({method:'GET',path})).not.toBeNull();
  expect(validateBridgeRequest({method:'POST',path:undo})).toBeNull();
  expect(validateBridgeRequest({method:'POST',path:undo,body:{}})).not.toBeNull();
  expect(validateBridgeRequest({method:'POST',path:undo.replace('b'.repeat(32),'id')})).not.toBeNull();
});

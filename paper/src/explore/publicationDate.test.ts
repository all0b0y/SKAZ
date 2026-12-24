import { describe, expect, it } from 'vitest';
import type { KbPublicationDate } from '../types';
import { canCheck, publicationEvidence, publicationLabel, publicationPath, publicationYear } from './publicationDate';

const unknown: KbPublicationDate = {origin:'unknown',year:null,date:null,precision:'unknown',evidence_url:null};

describe('Publication dates in Explore and Materials', () => {
  it('describes the source without turning a guess or a range into a precise date', () => {
    expect(publicationLabel({...unknown,year:2024,month:3,precision:'month',origin:'crossref'}))
      .toEqual({label:'2024',note:'Mar',published:'Mar 2024',from:'Crossref, by DOI'});
    expect(publicationLabel({...unknown,year:2021,precision:'year',origin:'text',guess:true}))
      .toMatchObject({label:'about 2021',note:'from the text'});
    expect(publicationLabel({...unknown,year:2011,year_end:2014,precision:'year',origin:'text',guess:true}))
      .toMatchObject({label:'2011–2014'});
  });

  it('shows the check date for unknown work and respects an explicit no-date decision', () => {
    expect(publicationLabel({...unknown,checked_at:'2026-12-15T12:00:00Z'}))
      .toMatchObject({label:'No date',note:'checked 15 Dec'});
    expect(publicationLabel({...unknown,origin:'user'}))
      .toMatchObject({label:'No date',from:'You'});
  });

  it('keeps textual evidence distinct from confirmed dates and catalogue searches', () => {
    expect(publicationEvidence({...unknown,origin:'text',guess:true,year:2011,year_end:2014,precision:'year'},true))
      .toMatchObject({text:'mentions 2011 and 2014'});
    expect(publicationEvidence({...unknown,checked_at:'2026-12-15T12:00:00Z'},false))
      .toEqual({file:'—',text:'—'});
    expect(publicationEvidence({...unknown,origin:'user'},true)).toBeNull();
  });

  it('accepts whole calendar years and always edits the imported material first', () => {
    for (const value of ['','-1','0','2026.5','20e2','10000']) {expect(publicationYear(value)).toBeNull();}
    expect(publicationYear(' 1 ')).toBe(1);
    expect(publicationYear('9999')).toBe(9999);
    expect(publicationPath('book','result')).toBe('/kb/materials/book/publication');
    expect(publicationPath(undefined,'result')).toBe('/kb/explore/findings/result/publication');
    expect(publicationPath()).toBeNull();
  });
});

it('looks for a missing date again after a month, unless the user said there is none', () => {
  const now = Date.parse('2026-01-31T12:00:00Z');
  expect(canCheck(unknown, now)).toBe(true);
  expect(canCheck({...unknown,checked_at:'2026-01-01T12:00:00Z'}, now)).toBe(true);
  expect(canCheck({...unknown,checked_at:'2026-01-01T12:00:01Z'}, now)).toBe(false);
  expect(canCheck({...unknown,origin:'user'}, now)).toBe(false);
  expect(canCheck({...unknown,year:2020}, now)).toBe(false);
});

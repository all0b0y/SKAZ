import { AnimalLoader } from '../shared/AnimalLoader';
import { useCallback, useMemo, useState } from 'react';
import { Dialog, get, go, invalidate, report, send, toast, useData } from '../core';
import type { KbEndpoints, KbFragment, KbFreshnessMark, KbLinkObservation } from '../types';
import { materialPath } from './data';
import { archiveUrl, knownParagraphs, newSection } from './reading';

type Fresh = KbEndpoints['GET /kb/materials/{material_id}/freshness'];
type Act = KbEndpoints['POST /kb/freshness/marks/{mark_id}/act'];
type Repeats = KbEndpoints['GET /kb/materials/{material_id}/repeats'];
type Passage = Pick<KbFragment,'role'|'seg'|'text'>;
const day = new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',timeZone:'UTC'});
const titles = {
  new_version:'There is a newer version of this paper',
  retracted:'This paper was retracted',
  link_gone:'The original page is gone',
  newer_contradicts:'A newer source disagrees',
};

function when(iso: string | null) {
  if (iso && Number.isFinite(Date.parse(iso))) {return day.format(new Date(iso));}
  return '';
}

function details(mark: KbFreshnessMark, pages: number, check?: KbLinkObservation | null) {
  const date = when(mark.checked_at);
  if (mark.kind === 'link_gone') {
    const twice = check?.outcome === 'confirmed_gone' && check.first_gone_at;
    return (twice ? 'Checked twice, last' : 'Checked') + (date ? ' on ' + date : '') + '. Your copy is safe.';
  }
  if (mark.kind === 'new_version' && mark.version) {
    const published = when(mark.publication.date);
    const version = mark.version.replace(/^v/i,'');
    const current = mark.current_version?.replace(/^v/i,'');
    return 'Version ' + version + (published ? ' came out on ' + published : ' is available') +
      (current ? '. Yours is version ' + current : '') + '.';
  }
  if (mark.kind === 'retracted') {
    const count = ['','One','Two','Three'][pages] ?? String(pages);
    const citation = pages ? count + (pages === 1 ? ' wiki page cites it.' : ' wiki pages cite it.') : '';
    const source = [mark.evidence_label,date].filter(Boolean).join(', ');
    return [source && source + '.',citation].filter(Boolean).join(' ') || mark.reason;
  }
  return mark.reason;
}

function Notice({mark:source, check, refresh}: {mark:KbFreshnessMark; check?:KbLinkObservation|null; refresh:()=>void}) {
  const [busy, wait] = useState(false);
  const [open, show] = useState(false);
  const [saved, setSaved] = useState<{source:KbFreshnessMark; updated:KbFreshnessMark}>();
  const mark = saved?.source === source ? saved.updated : source;
  if (mark.kept_marked) {return null;}
  const pages = new Map(mark.affected_statements.map(ref => [ref.page_id,ref.title]));
  const archive = mark.kind === 'link_gone' && archiveUrl(mark.evidence_url ?? check?.url ?? null);
  async function act(action: Act['body']['action']) {
    if (busy) {return;}
    wait(true);
    try {
      const result = await send<Act['response']>('POST','/kb/freshness/marks/' + encodeURIComponent(mark.id) + '/act',{action});
      setSaved({source,updated:result.mark});
      refresh();
      if (action === 'replace_version') {
        invalidate('materials:paper:');
        toast(result.ingest_job_id ? 'New version added to Materials and queued for the wiki.' : 'New version added to Materials.', 'ok');
      }
    } catch (error) {report(error);}
    finally {wait(false);}
  }
  return <div className="m54-note">
    <span>{busy && <AnimalLoader size="inline"/>}{titles[mark.kind]}<small>{details(mark,pages.size,check)}</small></span>
    {mark.kind === 'new_version' && mark.actions.includes('replace_version') &&
      <button type="button" className="btn sm" disabled={busy} onClick={() => void act('replace_version')}>
        {mark.version ? 'Get version ' + mark.version.replace(/^v/i,'') : 'Get new version'}
      </button>}
    {(mark.kind === 'retracted' || mark.kind === 'newer_contradicts') && pages.size > 0 &&
      <button type="button" className="btn sm" onClick={() => show(true)}>Show the pages</button>}
    {archive && <a className="btn sm" href={archive} target="_blank" rel="noopener noreferrer">Search the archive</a>}
    {mark.actions.includes('keep_marked') && <button type="button" className="btn ghost sm" disabled={busy}
      onClick={() => void act('keep_marked')}>Dismiss</button>}
    {open && <Dialog title="Citing pages" onClose={() => show(false)}>
      {[...pages].map(([id,title]) => <button type="button" key={id} className="mi" onClick={() => {
        show(false); go('wiki',{p:id});
      }}><span className="t">{title}</span></button>)}
    </Dialog>}
  </div>;
}

export function Freshness({id}: {id:string}) {
  const key = 'materials:freshness:' + id;
  const {data} = useData(key,() => get<Fresh['response']>(materialPath(id) + '/freshness'));
  const visible = data?.marks.filter(mark => mark.material_id === id && !mark.kept_marked);
  return visible?.length ? <div className="m54-fresh">
    {visible.map(mark => <Notice key={mark.id} mark={mark} check={data?.last_link_check}
      refresh={() => invalidate(key)} />)}
  </div> : null;
}

export function useRepeats(id:string, fragments:ReadonlyArray<Passage>) {
  const {data} = useData('materials:repeats:' + id, () => get<Repeats['response']>(materialPath(id) + '/repeats'));
  const [folded, setFolded] = useState(false);
  const reveal = useCallback(() => setFolded(false),[]);
  const result = data?.material_id === id && data.status === 'checked' ? data : undefined;
  const known = useMemo(() => {
    const matches = knownParagraphs(result?.paragraphs ?? []);
    const paragraphs = new Map<number,string>();
    if (!matches.size) {return paragraphs;}
    for (const f of fragments) {
      const title = matches.get(f.seg);
      if (title !== undefined && f.role === 'paragraph') {paragraphs.set(f.seg,title);}
    }
    return paragraphs;
  },[result,fragments]);
  const hint = useMemo(() => known.size ? newSection(fragments,known) : undefined,[fragments,known]);
  const summary = result?.percent ? <div className="m54-note">
    <span>About {result.percent}% of this is already in your wiki{hint && <small>{hint}</small>}</span>
    {!!known.size && <button type="button" className="btn sm" onClick={() => setFolded(value => !value)}>
      {folded ? 'Show everything' : 'Hide what’s known'}
    </button>}
  </div> : null;
  const hidden = (f?: Passage) => !!f && folded && known.has(f.seg);
  function fold(items:ReadonlyArray<Passage>, index:number) {
    if (!hidden(items[index]) || hidden(items[index - 1])) {return null;}
    let count = 1;
    while (hidden(items[index + count])) {count++;}
    return <button type="button" key={index} className="m54-fold" onClick={reveal}>
      {count} {count === 1 ? 'paragraph' : 'paragraphs'} you already have
    </button>;
  }
  return {summary,known,hidden,fold,reveal};
}

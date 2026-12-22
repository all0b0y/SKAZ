import { get, go, invalidate, report, send, useData } from '../core';
import type { useFinder } from '../core';
import type { KbAreaMap, KbDiscussion, KbFinding, KbMentions } from '../types';
import { ArticleDetail } from './ArticleDetail';
import { Publication } from './Publication';

export const findingPath = (f: KbFinding) => '/kb/explore/findings/' + encodeURIComponent(f.id);

async function ask(f: KbFinding) {
  try {
    const discussion = await send<KbDiscussion>('POST', findingPath(f) + '/discuss');
    invalidate('chats');
    go('chats', {c:discussion.chat_id, prompt:'Что нового в статье «' + f.work.title + '» по сравнению с моей библиотекой?'});
  } catch (error) { report(error); }
}

// r053-paper/src/js/explore.js, rowHTML. Mount the folded abstract only when requested.
export function Paper({item, open, added, busy, add, skip, row}: {
  item:KbFinding; open:boolean; added?:string; busy:boolean; add:()=>void; skip:()=>void;
  row:ReturnType<ReturnType<typeof useFinder>['row']>;
}) {
  const x = item.work;
  const links = [...item.wiki_refs, ...item.cites_materials];
  const why = item.origin.note || item.reason;
  return <div className={'x-row x54-r' + (open ? ' is-open' : '') + (added ? ' is-added' : '')} data-id={item.id} role="row" aria-selected={open || row['aria-selected'] === true}>
    <Publication materialId={item.material_id ?? undefined} findingId={item.id} publication={x.publication} title={x.title} createdAt={item.created_at}/>
    <button type="button" className="x-row__main" data-act="x-sel" data-id={item.id} aria-expanded={open} {...row}>
      <span className="x-row__t"><b>{x.title}</b><span className="w">{why}</span></span>
    </button>
    <span className="x-row__acts">{added || busy ? <span className="mst" data-tone="accent"><i aria-hidden="true"/>{busy ? 'Adding…' : added}</span> :
      <><button type="button" className="btn sm" data-act="x-add" data-id={item.id} onClick={add}>Add</button>
        <button type="button" className="btn ghost sm" data-act="x-skip" data-id={item.id} onClick={skip}>Not now</button></>}</span>
    <div className="x-row__fold"><div>{open && <ArticleDetail work={x} id={item.id}
      summary={item.new_line || x.abstract || item.theses[0]?.text || why} readUrl={item.read_url}>
        {!!links.length && <span className="x-conn">Connects to</span>}
        {links.map((link, index) => <span className="x-link" key={index}><span className="t">{link.title}</span></span>)}
        <span className="sp"/>
        <button type="button" className="btn ghost sm" data-act="x-ask" data-id={item.id} onClick={() => void ask(item)}>Ask about it</button>
    </ArticleDetail>}</div></div>
  </div>;
}

export function Suggestions({run}: {run:(text:string)=>void}) {
  const map = useData('explore:map', () => get<KbAreaMap>('/kb/explore/map'));
  const hints = useData('explore:hints', () => get<KbMentions>('/kb/paper/mentions', {limit:4}));
  const suggestions = [
    ...(map.data?.worth_closing ?? []).slice(0, 1).map(a => ({q:a.name, from:a.gap_reason || 'from your wiki'})),
    ...(hints.data?.chats ?? []).slice(0, 1).map(c => ({q:c.title, from:'your chat «' + c.title + '»'})),
    ...(hints.data?.pages ?? []).filter(p => p.kind === 'concept').map(p => ({q:p.title, from:'from your wiki'})),
  ].filter(x => x.q.length <= 300).slice(0, 3);
  return <div className="x-try">{!!suggestions.length && <span className="x-try__k">Try</span>}
    {suggestions.map((t, i) => <button type="button" className="x-try__b" key={i} data-act="x-try" onClick={() => run(t.q)}><b>{t.q}</b><small>{t.from}</small></button>)}
  </div>;
}

import { go, invalidate, report, send } from '../core';
import type { useFinder } from '../core';
import type { KbDiscussion, KbFinding } from '../types';
import { findingPath } from './decide';
import { ArticleDetail } from './ArticleDetail';
import { Publication } from './Publication';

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

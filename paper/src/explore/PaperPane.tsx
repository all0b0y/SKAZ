import { Icon, openReader } from '../core';
import { askHere } from '../chats/beside';
import type { KbFinding, KbThesis } from '../types';
import { external } from './ArticleDetail';
import { Decision } from './decide';
import type { Decide } from './decide';
import { shortName } from './names';
import { Publication } from './Publication';
import { QUESTIONS } from './questions';
import type { useQuestion } from './questions';

const against: Record<KbThesis['label'], string> = {
  new: 'New to your wiki', extends: 'Adds to your wiki', contradicts: 'Disagrees with your wiki', branch: 'A side branch', covered: 'Already in your wiki',
};
type Props = { item: KbFinding; same?: KbFinding; open: (workId: string) => void; decide: Decide; close: () => void; ask: ReturnType<typeof useQuestion>; asked: () => void };

/** One paper beside the conversation. What the paper says and what SKAZ concluded stand apart. */
export function PaperPane({ item, same, open, decide, close, ask, asked }: Props) {
  const { work } = item;
  const url = external(work, item.read_url);
  const name = shortName(work.title) ?? work.title;
  const put = (text: string) => { asked(); askHere(text); };
  const full = item.imported_content === 'pdf' || item.imported_content === 'full_text';
  return <>
    <header className="tp-h"><span className="x-lbl">Paper</span><span className="sp"/><Decision item={item} decide={decide}/>
      <button type="button" className="ib sm" aria-label="Close the paper" data-tip="Close" data-tip-pos="below" onClick={close}><Icon name="x"/></button></header>
    <div className="tp-scroll" key={work.id} tabIndex={-1}>
      <h2>{work.title}</h2>
      <p className="t-meta x-by2">{work.authors.slice(0, 6).join(', ')}{work.authors.length > 6 && ' and ' + (work.authors.length - 6) + ' more'}</p>
      <div className="x-src"><Publication materialId={item.material_id ?? undefined} findingId={item.id} publication={work.publication} title={work.title} createdAt={item.created_at}/>
        {work.venue && <span className="t-meta">{work.venue}</span>}
        {url && <button type="button" className="btn line sm" data-act="x-external" data-id={item.id}
          onClick={() => window.open(url.href, '_blank', 'noopener,noreferrer')}>{url.hostname}<Icon name="arrow-up-right"/></button>}</div>
      <p className="x-why"><Icon name="sparkles"/>{item.origin.note || item.reason}</p>
      {same && <p className="x-why"><Icon name="layers"/><span>The same idea as <button type="button" className="x-lnk" onClick={() => open(same.work.id)}>{same.work.title}</button></span></p>}
      <div className="x-q4">{QUESTIONS.map(([kind, label]) => <button type="button" key={kind} data-act="x-ask" data-q={kind} onClick={() => put(ask(kind, name))}><span>{label}</span><Icon name="arrow-right"/></button>)}</div>
      <h3>What the paper says</h3>
      <p className="x-abs">{work.abstract ?? 'The catalogue has no abstract for this paper.'}</p>
      {!!item.theses.length && <><h3>Compared with your wiki <small>SKAZ’s conclusion</small></h3>
        <ul className="x-says">{item.theses.map((thesis, i) => <li key={i}><span>{thesis.text}</span>
          <small>{against[thesis.label]}{thesis.wiki_refs.map(ref => <button type="button" className="x-a" key={ref.page_id} onClick={() => openReader('wiki', ref.page_id)}>{ref.title}</button>)}</small></li>)}</ul></>}
      {!!item.cites_materials.length && <><h3>Cites your materials</h3>
        <ul className="x-says">{item.cites_materials.map(ref => <li key={ref.material_id}><button type="button" className="x-a" onClick={() => openReader('material', ref.material_id)}>{ref.title}</button></li>)}</ul></>}
      <div className="x-full"><Icon name={full ? 'circle-check' : 'file-text'}/><span><b>{full ? 'The full text is in Materials' : 'You see the abstract'}</b>
        <small>{full ? 'Answers can point to the place in it.' : 'The specialist opens the full text when a question needs it and the paper is free to read.'}</small></span>
        {!full && <button type="button" className="btn line sm" data-act="x-ask-full" onClick={() => put(ask('full', name))}>Read in full</button>}</div>
    </div>
  </>;
}

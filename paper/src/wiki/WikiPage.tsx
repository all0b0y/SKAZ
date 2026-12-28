import { AnimalLoader, LoadingOverlay } from '../shared/AnimalLoader';
import { Fragment, lazy, Suspense, useEffect, useRef, useState } from 'react';
import { closeReader, get, go, Icon, invalidate, Markdown, openReader, report, send, toast, useData, useRoute } from '../core';
import type { KbCitation, KbMaterial, KbPage, KbWikiFixPart } from '../types';
import { groupCitations } from '../chats/citations';
import { dateLabel, kinds, materialLabel, pagePath, time, WIKI } from './data';
import { DeletePages, History, PersonalNote, personal } from './PageActions';
import type { ReaderProps } from './Reader';
import { STATUS } from './r053.js';
import { chatTitle } from '../chats/model';
import { Strip, usePast } from '../shell/Strip';

const NewDeck = lazy(() => import('../study/NewDeck'));
const Connections = lazy(() => import('../graph/Connections'));
type Fix = { id: string; block_id: string; chat_id: string; message_id: string; title: string; replacement: string; reason: string };
type Context = {
  by: 'user' | 'agent'; disputed: Array<string>; fixes: Array<Fix>; chats: Array<{ id: string; title: string }>;
  sources: Array<{ id: string; title: string; kind: KbMaterial['kind']; year: number | null }>;
};
const label = (source: KbCitation) => typeof source.start_ms === 'number' ? time(source.start_ms)
  : source.page ? `p. ${source.page}` : `¶ ${source.index ?? source.seg}`;

function Correction({ fix, shown }: { fix: Fix; shown: boolean }) {
  const [expanded, setExpanded] = useState(shown);
  const [pending, setPending] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  async function apply() {
    setPending(true);
    try {
      const result = await send<KbWikiFixPart>('POST', '/kb/chats/' + encodeURIComponent(fix.chat_id)
        + '/messages/' + encodeURIComponent(fix.message_id) + '/wiki-fixes/' + encodeURIComponent(fix.id) + '/apply');
      invalidate('wiki'); invalidate('chats'); invalidate('materials:paper:');
      if (result.status === 'applied') {toast('Correction saved', 'ok');}
      else {toast('This sentence has changed. The correction was not applied.', 'info');}
    } catch (error) { report(error); setPending(false); }
  }
  async function keep() {
    setPending(true);
    try {
      await send('POST', WIKI + '/dismiss', {message_id:fix.message_id, fix_id:fix.id});
      setDismissed(true); invalidate('wiki');
    } catch (error) { report(error); setPending(false); }
  }
  if (dismissed) {return null;}
  return <div className="wk-fix" data-fix-banner data-open={expanded}>
    <button type="button" className="wk-fix__line" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <i className="wk-fix__dot" aria-hidden /><span>A correction is ready for this sentence</span>
      <span className="wk-fix__src">«{fix.title}»</span><span className="wk-fix__show">{expanded ? 'Hide' : 'Show'}</span>
    </button>
    <div className="wk-fix__fold"><div>
      <div className="wk-fix__new">{fix.replacement}</div><div className="wk-fix__why">{fix.reason} · found while answering «{fix.title}»</div>
      <div className="wk-fix__actions">{pending && <AnimalLoader size="inline"/>}<button type="button" className="btn fill sm" disabled={pending || !expanded} onClick={() => void apply()}>Use this sentence</button>
        <button type="button" className="btn ghost sm" disabled={pending || !expanded} onClick={() => void keep()}>Keep mine</button></div>
    </div></div>
  </div>;
}

function clean(text: string) {
  return text.replaceAll(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, target: string, title?: string) =>
    /#\^seg-\d+$/.test(target) ? '' : title || target.split('#')[0]?.split('/').at(-1) || target).trim();
}

const split = (row:string) => row.trim().replaceAll(/^\||\|$/g,'').split('|').map(v => v.trim());

// screens.js savingsHTML is for a label and a percentage. Preserve all other Markdown tables.
function WikiText({ text }: {text:string}) {
  const lines = text.split('\n');
  if (lines.length < 3 || !lines[1]?.includes('---')) {return <Markdown text={text} />;}
  const headings = split(lines[0] ?? '');
  const values = lines.slice(2).map(split);
  if (headings.length !== 2 || values.some(row => row.length !== 2 || !/^\d+(?:[.,]\d+)?%$/.test(row[1] ?? ''))) {
    return <Markdown text={text} />;
  }
  return <figure className="wk-data"><div className="tbl-wrap"><table className="tbl"><thead><tr>
    <th>{headings[0]}</th><th className="num">{headings[1]}</th><th className="wk-bar-h" />
  </tr></thead><tbody>{values.map(([title,value = ''],i) =>
    <tr key={i}><td>{title}</td><td className="num">{value}</td><td><span className="wk-bar" aria-hidden>
      {Array.from({length:30},(_,k) => <i key={k} className={k < Math.round(Number.parseFloat(value.replace(',','.')) / 2) ? 'on' : ''} />)}
    </span></td></tr>)}</tbody></table></div></figure>;
}

function Content({ page, context, seg, aside, onClose }: {
  page: KbPage; context?: Context; seg?: string; aside?: boolean; onClose: () => void;
}) {
  const { p } = useRoute();
  const [open, setOpen] = useState('');
  const [editing, setEditing] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const [past, heading] = usePast();
  const note = page.kind === 'note';
  const descriptor = page.kind === 'deck' || page.kind === 'test' ? ['layers', page.kind, 'Study'] : kinds[page.kind];
  const blocks = page.blocks.filter(b => !personal(b));
  const citations = blocks.flatMap(b => b.citations);
  const sourceNumbers = new Map(groupCitations(citations).map(group => [group.materialId,group.number]));
  const facts = blocks.filter(b => b.citations.length);
  // Compare only claims explicitly flagged by the discrepancy service.
  const compared = facts.filter(b => context?.disputed.includes(b.id))
    .flatMap(block => block.citations.map(source => ({source, quote:source.quote || clean(block.text)})));
  const linked = [...page.related, ...page.mentioned_in];
  const openCitation = (source: KbCitation) => {
    if (aside) {go('materials', { m: source.material_id, seg: source.seg }); return;}
    setOpen('');
    openReader('material', source.material_id, source.seg, {rows:citations,index:citations.indexOf(source)});
  };
  const cite = (source: KbCitation) => {
    const n = sourceNumbers.get(source.material_id);
    return <button type="button" key={citations.indexOf(source)} className="kb-cite" data-material={source.material_id} data-seg={source.seg}
      aria-label={`Source ${n}`} title={source.available ? source.material_title ?? label(source) : 'Source unavailable'}
      disabled={!source.available} onClick={() => openCitation(source)}>{n}</button>;
  };
  const dismiss = () => setOpen('');
  useEffect(() => {
    const el = seg ? root.current?.querySelector(`[data-block="${CSS.escape(seg)}"]`)
      : p.fix ? root.current?.querySelector('[data-fix-banner]') : null;
    el?.scrollIntoView({ block: 'center' });
  }, [seg, p.fix, context]);
  return <div className="pg" ref={root}><div className="pg-in read wk-page">
    {!aside && <Strip section="wiki" up={onClose} path={descriptor[2]} late={{title:page.title, shown:past}}/>}
    <header className="pg-head"><h1 className="pg-title" ref={heading}>{page.title}</h1>
      <div className="pg-meta"><span className="st" data-tone="line"><Icon name={descriptor[0] ?? 'book-open'} />{descriptor[1]}</span>
        <span>Updated {dateLabel(page.updated_at)}</span>{context && <span>by {context.by === 'user' ? 'you' : 'the agent'}</span>}
        <span>{page.sources.length} source{page.sources.length === 1 ? '' : 's'}</span></div>
      <div className="pg-actions">
        {!aside && page.kind !== 'deck' && page.kind !== 'test' &&
          <button type="button" className="ib" aria-label="Connections" title="Connections"
            aria-expanded={open === 'connections'} onClick={() => {
              closeReader();
              setOpen(open === 'connections' ? '' : 'connections');
            }}><Icon name="graph" /></button>}
        <button type="button" className="ib" aria-label="History" title="History" onClick={() => setOpen('history')}><Icon name="history" /></button>
        <button type="button" className="ib" aria-label="Make cards" title="Make cards" onClick={() => setOpen('deck')}><Icon name="layers" /></button>
        <button type="button" className="ib w51-delb" aria-label={note ? 'Delete note' : 'Delete page'} title={note ? 'Delete note…' : 'Delete page…'} onClick={() => setOpen('delete')}><Icon name="trash-2" /></button>
        <button type="button" className="btn line sm" onClick={() => setEditing(true)}><Icon name="pencil" />{note ? 'Edit note' : 'Edit my note'}</button>
      </div>
    </header>
    {blocks[0] && !blocks[0].citations.length && !blocks[0].section && !(context?.fixes.some(f => f.block_id === blocks[0]?.id)) &&
      <p className="wk-lead" data-block={blocks[0].id}>{clean(blocks[0].text)}</p>}
    {!!facts.length && <section className="wk-sec"><div className="wk-sec__h"><h2>At a glance</h2>
      <span className="t-meta">{facts.length} claim{facts.length === 1 ? '' : 's'} · every one cited</span></div>
      <div className="tbl-wrap"><table className="tbl wk-facts"><thead><tr><th>Claim</th><th>What the sources say</th><th>Sources</th><th>Status</th></tr></thead>
        <tbody>{facts.map((b, i) => {
          const disputed = context?.disputed.includes(b.id);
          const available = b.citations.every(c => c.available);
          const status = disputed ? STATUS.disputed : available ? ['Cited', 'ok'] : STATUS.open;
          return <tr data-fact={i} key={b.id}><td><b>{b.section || clean(b.text)}</b></td>
            <td>{b.citations.map(c => c.quote).filter(Boolean).join(' · ') || (b.section ? clean(b.text) : '—')}</td><td>{b.citations.map(cite)}</td>
            <td><span className="wk-st" data-tone={status[1]}><i />{status[0]}</span></td></tr>;
        })}</tbody></table></div>
    </section>}
    <div className="wk-body t-read">{blocks.map((b, i) => {
      const fixes = context?.fixes.filter(f => f.block_id === b.id) ?? [];
      const value = clean(b.text);
      const lead = !blocks[0]?.citations.length && !blocks[0]?.section;
      const visible = i > 0 || !lead || fixes.length > 0;
      const rich = /[\n`]|\*\*|^#{1,6} |^[-*>] |\[.+?\]\(|\$\$/.test(value);
      return <Fragment key={b.id}>
        {b.section && b.section !== blocks[i - 1]?.section && <h2>{b.section}</h2>}
        {visible && (rich
          ? <div data-block={b.id} className={fixes.length ? 'wk-fixline' : undefined}>
              <WikiText text={value} />{b.citations.map(cite)}
            </div>
          : <p data-block={b.id} className={fixes.length ? 'wk-fixline' : undefined}>{value} {b.citations.map(cite)}</p>)}
        {fixes.map(f => <Correction fix={f} key={f.id} shown={p.fix === '1' || p.fix === f.id} />)}
      </Fragment>;
    })}</div>
    {compared.length > 1 && <section className="wk-sec"><div className="wk-sec__h"><h2>Do the sources agree?</h2></div>
      <div className="tbl-wrap"><table className="tbl wk-agree"><thead><tr><th>Source</th><th>Says</th><th>Where</th><th>Agrees</th></tr></thead>
        <tbody>{compared.map(({source, quote},i) => {
          const show = () => { if (source.available) {openCitation(source);} };
          return <tr className="row" tabIndex={0} key={i} onClick={show} onKeyDown={e => { if (e.key === 'Enter') {show();} }}>
            <td><span className="ref">{source.material_title || 'Source unavailable'}</span></td><td>{quote}</td>
            <td className="t-meta">{label(source)}</td><td><span className="kb-no">No</span></td>
          </tr>;
        })}</tbody></table></div></section>}
    {!!context?.sources.length && <section className="wk-sec"><div className="wk-sec__h"><h2>Sources</h2>
      <span className="t-meta">{context.sources.length} material{context.sources.length === 1 ? '' : 's'}</span></div>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Material</th><th>Kind</th><th className="num">Year</th></tr></thead>
        <tbody>{context.sources.map(source => {
          const openSource = () => go('materials', { m: source.id });
          return <tr className="row" tabIndex={0} key={source.id} onClick={openSource} onKeyDown={e => { if (e.key === 'Enter') {openSource();} }}>
            <td><b>{source.title}</b></td><td className="t-meta">{materialLabel[source.kind]}</td><td className="num">{source.year ?? '—'}</td></tr>;
        })}</tbody></table></div></section>}
    <PersonalNote page={page} editing={editing} toggle={setEditing} />
    <section className="wk-sec"><div className="wk-sec__h"><h2>Linked pages</h2></div>
      <div className="wk-refs">{linked.map(ref => {
        const study = ref.kind === 'deck' || ref.kind === 'test';
        const k = ref.kind === 'deck' || ref.kind === 'test' ? undefined : kinds[ref.kind];
        return <button type="button" className="ref" key={ref.id} onClick={() => study ? go('study', ref.kind === 'test' ? {test:ref.id} : { d:ref.id }) : go('wiki', { p: ref.id })}>
          <Icon name={k?.[0] ?? 'layers'} /><span className="t">{ref.title}</span><span className="m">{k ? 'Wiki · ' + k[1] : 'Study'}</span></button>;
      })}</div></section>
    {!!context?.chats.length && <section className="wk-sec"><div className="wk-sec__h"><h2>From chats</h2></div><div className="wk-refs">
      {context.chats.map(chat => <button type="button" className="ref" key={chat.id} onClick={() => go('chats', { c: chat.id })}><Icon name="message-circle" />
        <span className="t">{chatTitle(chat.title)}</span><span className="m">Chat</span></button>)}</div></section>}
    {open === 'connections' && <Suspense fallback={<LoadingOverlay/>}><Connections id={page.id} onClose={dismiss} /></Suspense>}
    {open === 'deck' && <Suspense fallback={<LoadingOverlay/>}><NewDeck pageId={page.id} onClose={dismiss} /></Suspense>}
    {open === 'history' && <History page={page} close={dismiss} />}
    {open === 'delete' && <DeletePages ids={[page.id]} close={dismiss} onDeleted={onClose} />}
  </div></div>;
}

export default function WikiPage({ id, seg, onClose, aside }: ReaderProps) {
  const { data, error, reload } = useData('wiki:page:' + id, () => get<KbPage>(pagePath(id)));
  const context = useData('wiki:context:' + id, () => get<Context>(WIKI + '/context', { page_id: id }));
  useEffect(() => { if (context.error) {report(context.error);} }, [context.error]);
  const bar = !aside && <Strip section="wiki" up={onClose}/>;
  if (error) {return <div className="pg"><div className="pg-in">{bar}<button type="button" className="lnk" onClick={onClose}>Wiki</button>
    <p role="alert">{error.message} <button type="button" className="lnk" onClick={reload}>Retry</button></p></div></div>;}
  return data ? <Content key={id} page={data} context={context.data} seg={seg} aside={aside} onClose={onClose} />
    : <>{bar}<AnimalLoader size="page" label="Loading page…"/></>;
}

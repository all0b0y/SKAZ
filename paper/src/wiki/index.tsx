import { AnimalLoader } from '../shared/AnimalLoader';
import './wiki.css';
import { dotsN } from './r053.js';
import { Fragment, lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Dialog, get, go, Icon, invalidate, openReader, Popover, RenameBar, report, SelectionBar, send, Side, toast, useData, useFinder, useRoute } from '../core';
import type { KbPage } from '../types';
import { copy, dateLabel, kinds, pagePath, sections, useCatalog, useWindowRows, WIKI } from './data';
import type { Kind, PageName, Stats } from './data';
import { CheckPages } from './CheckPages';
import { RecentlyDeleted } from './Deleted';
import { MergePage } from './MergePage';
import { DeletePages } from './PageActions';
import { NewTopic, Topics } from './Topics';
import { Figure, Strip } from '../shell/Strip';

const Reader = lazy(() => import('./Reader'));
function PageForm({ close }: { close: () => void }) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [pending, setPending] = useState(false);
  async function save() {
    if (pending) {return;}
    setPending(true);
    try {
      const result = await send<KbPage>('POST', WIKI + '/note', { title: title.trim(), body: body.trim() });
      invalidate('wiki');
      close();
      go('wiki', { p: result.id });
    } catch (error) { report(error); setPending(false); }
  }
  return <Dialog title="New page" className="r51n" onClose={close}>
    <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <label className="r51n__l"><span>Title</span><input className="r51n__t" value={title} autoFocus onFocus={e => e.target.select()} maxLength={200} onChange={e => setTitle(e.target.value)} /></label>
      <label className="r51n__l"><span>Note</span><textarea rows={9} className="r51n__b" value={body} maxLength={100_000} onChange={e => setBody(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); }
      }} /></label>
      <div className="dialog__foot"><button type="button" className="btn ghost" onClick={close}>Cancel</button>
        <button type="submit" className="btn fill" disabled={!title.trim() || !body.trim() || pending}>Save note</button>
      </div>
    </form>
  </Dialog>;
}

const open = (id: string) => go('wiki', { p: id });

const spacer = (height: number) => height > 0 && <tr aria-hidden><td colSpan={6} style={{ height, padding: 0, border: 0 }} /></tr>;

function usePageActions({rows, all}: ReturnType<typeof useCatalog>) {
  const { p } = useRoute();
  const [remove, setRemove] = useState<Array<string>>([]);
  const [edit, setEdit] = useState<PageName>();
  const [merge, setMerge] = useState<PageName>();
  const [menu, setMenu] = useState<{ anchor: HTMLElement; ids: Array<string> }>();
  const ids = useMemo(() => rows.map(row => row.id), [rows]);
  const rename = (id: string) => setEdit(finder.records?.get(id) ?? rows.find(row => row.id === id));
  const copyNames = (selection: Array<string>) => {
    const chosen = new Set(selection);
    const source = finder.records?.values() ?? rows;
    const titles: Array<string> = [];
    for (const page of source) {
      if (chosen.has(page.id)) {titles.push(page.title);}
    }
    void copy(titles.join('\n'));
  };
  const finder: ReturnType<typeof useFinder<PageName>> = useFinder<PageName>({
    all,
    ids, onOpen: open, onPreview: id => openReader('wiki', id), onDelete: setRemove, onRename: rename, onCopy: copyNames,
    onContext: (id, event) => setMenu({ anchor: event.currentTarget,
      ids: finder.selected.has(id) ? [...finder.selected] : [id] }),
  });
  const actions = (selection: Array<string>, context: boolean) => {
    const item = (name: string, label: string, action: () => void) =>
      <button type="button" className={context ? 'mi' : 'btn ghost sm'} onClick={() => { setMenu(undefined); action(); }}><Icon name={name} />{label}</button>;
    const id = selection.length === 1 ? selection[0] : undefined;
    const page = id && rows.find(row=>row.id === id);
    return <>{context && id && item('book-open', 'Open', () => open(id))}
      {id && item('pencil', 'Rename', () => rename(id))}
      {page && page.kind === 'concept' && item('square-stack', 'Merge', () => setMerge(page))}
      {item('copy', 'Copy', () => copyNames(selection))}
      {item('trash-2', 'Delete', () => setRemove(selection))}</>;
  };
  const overlays = <>
    {menu && <Popover anchor={menu.anchor} onClose={() => setMenu(undefined)}>{actions(menu.ids, true)}</Popover>}
    {edit && <RenameBar value={edit.title} title="Rename page" onClose={() => { setEdit(undefined); finder.clear(); }}
      onSave={async title => {
        await send('PATCH', pagePath(edit.id), {title});
        invalidate('wiki'); invalidate('materials:paper:refs:');
      }} />}
    {!!remove.length && <DeletePages ids={remove} close={() => setRemove([])} onDeleted={removed => {
      finder.clear(); setRemove([]);
      if (p.p && removed.includes(p.p)) {go('wiki');}
    }} />}
    {merge && <MergePage page={merge} close={()=>setMerge(undefined)} done={target=>{
      finder.clear();
      if (p.p === merge.id) {go('wiki',{p:target});}
    }}/>}
    {!!finder.selected.size && !merge && !edit && !remove.length && <SelectionBar count={finder.selected.size} onClose={finder.clear}>{actions([...finder.selected], false)}</SelectionBar>}
  </>;
  return { row: finder.row, overlays };
}

function Tail({ feed, sidebar = false }: { feed: ReturnType<typeof useCatalog>; sidebar?: boolean }) {
  return <>
    <div ref={feed.tail} style={{ height: 1 }} aria-busy={!!feed.loading}/>
    {feed.loading && !feed.error && (feed.rows.length
      ? <span role="status" className="t-meta"><AnimalLoader size="inline"/> Loading more…</span>
      : !sidebar && <AnimalLoader size="panel" label="Loading pages…"/>)}
    {feed.error && <p className="t-meta" role="alert">{feed.error} <button type="button" className="lnk" onClick={feed.retry}>Retry</button></p>}
  </>;
}

function SideList({ query, total }: { query: string; total?: number }) {
  const { p } = useRoute();
  const feed = useCatalog(undefined, query);
  const win = useWindowRows(feed.rows.length, 34);
  const finder = usePageActions(feed);
  return <div className="sd-list" id="wk-list" onScroll={win.scroll}>
    <button type="button" className="sd-row" aria-current={(!p.p && !p.topics) || undefined} onClick={() => go('wiki')}><Icon name="table" />
      <span className="t">All pages</span><span className="n">{total ?? '—'}</span>
    </button>
    <div style={{ height: win.before }} />
    {feed.rows.slice(win.first, win.last).map((page, i) => <Fragment key={page.id}>
      {feed.rows[win.first + i - 1]?.kind !== page.kind && <div className="sd-group">{kinds[page.kind][2]}</div>}
      <button type="button" className="sd-row" data-id={page.id} aria-current={page.id === p.p || undefined} {...finder.row(page.id)}>
        <Icon name={kinds[page.kind][0]} /><span className="t">{page.title}</span><span className="n">{dateLabel(page.updated)}</span>
      </button>
    </Fragment>)}
    <div style={{ height: win.after }} />
    {!feed.rows.length && !feed.loading && !feed.error && <div className="sd-foot">No pages match this search.</div>}
    <Tail feed={feed} sidebar />{finder.overlays}
  </div>;
}

type IndexProps = {kind?: Kind; select: (kind?: Kind) => void; stats?: Stats; total?: number};
function Header({kind,select,stats,total}: IndexProps) {
  const {p} = useRoute();
  const [creating, setCreating] = useState(false);
  return <>
    <Strip section="wiki" meta={<><Figure value={total} one="page"/><Figure value={stats?.citations} one="citation"/>
      <Figure value={stats?.disputed} one="disputed claim"/></>}>
      {p.topics ? <NewTopic/> :
        <button type="button" className="btn fill sm" onClick={() => setCreating(true)}><Icon name="plus" />New page</button>}
    </Strip>
    <div className="pg-bar"><div className="tabs" role="tablist" aria-label="Kinds">
      <button type="button" role="tab" onClick={() => select()} aria-selected={!p.topics && !kind}>
        All pages<span className="n">{total ?? '—'}</span>
      </button>
      <button type="button" role="tab" onClick={() => go('wiki',{topics:1})} aria-selected={!!p.topics}>Topics</button>
      {sections.map(k => <button type="button" key={k} role="tab" onClick={() => select(k)} aria-selected={!p.topics && k === kind}>
        {kinds[k][2]}<span className="n">{stats?.counts[k] ?? 0}</span>
      </button>)}
    </div></div>
    {creating && <PageForm close={() => setCreating(false)} />}
  </>;
}

function Index(props: IndexProps) {
  const feed = useCatalog(props.kind);
  const win = useWindowRows(feed.rows.length, 66);
  const finder = usePageActions(feed);
  const pending = useMemo(() => new Set(props.stats?.pending), [props.stats]);
  return <div className="pg" onScroll={win.scroll}><div className="pg-in">
    <Header {...props}/>
    {!props.kind && <CheckPages/>}
    <div className="tbl-wrap"><table className="tbl wk-index"><thead><tr>
      <th>Page</th><th>Kind</th><th>Sources</th><th className="num">Links</th><th>Updated</th><th>By</th>
    </tr></thead><tbody>
      {spacer(win.before)}
      {feed.rows.slice(win.first, win.last).map(page => <tr key={page.id} data-id={page.id} className="row" tabIndex={0} {...finder.row(page.id)}>
        <td><div className="wk-cell"><span><b style={{display: 'inline-block', maxWidth: '100%', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', verticalAlign: 'bottom'}}>{page.title}</b>{pending.has(page.id) && <em className="wk-pend">change suggested</em>}<small>{page.summary}</small></span></div></td>
        <td className="t-meta">{kinds[page.kind][1]}</td>
        <td dangerouslySetInnerHTML={{ __html: dotsN(Number(page.sources)) }} />
        <td className="num">{page.links}</td><td className="t-meta">{dateLabel(page.updated)}</td><td className="t-meta">{page.author === 'user' ? 'You' : 'Agent'}</td>
      </tr>)}
      {spacer(win.after)}
    </tbody></table></div>
    <Tail feed={feed} />
    {!props.kind && <RecentlyDeleted/>}{finder.overlays}
  </div></div>;
}

export default function Wiki() {
  const { p } = useRoute();
  const [kind, setKind] = useState<Kind>();
  const [search, setSearch] = useState(p.q ?? '');
  const [query, setQuery] = useState(search);
  const stats = useData('wiki:stats', () => get<Stats>(WIKI + '/stats'));
  const total = stats.data ? sections.reduce((n, k) => n + (stats.data?.counts[k] ?? 0), 0) : undefined;
  useEffect(() => { if (stats.error) {toast(stats.error.message, 'error');} }, [stats.error]);
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 85);
    return () => clearTimeout(timer);
  }, [search]);
  return <>
    <Side>
      <label className="field sd-search"><Icon name="search" /><input type="search" placeholder="Search wiki" aria-label="Search wiki" maxLength={500}
        value={search} onChange={e => setSearch(e.target.value)} /></label>
      <SideList key={query} query={query} total={total} />
    </Side>
    {p.p ? <Suspense fallback={<><Strip section="wiki" up={() => go('wiki')}/><AnimalLoader size="page" label="Loading page…"/></>}><Reader kind="wiki" id={p.p} seg={p.seg} onClose={() => go('wiki')} /></Suspense>
      : p.topics ? <div className="pg" key={p.topic}><div className="pg-in">
        <Header select={k => {setKind(k); go('wiki');}} stats={stats.data} total={total}/>
        <Topics id={p.topic}/>
      </div></div>
      : <Index key={kind ?? 'all'} kind={kind} select={setKind} stats={stats.data} total={total} />}
  </>;
}

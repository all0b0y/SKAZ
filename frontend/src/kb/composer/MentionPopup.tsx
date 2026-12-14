import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KbMentions, KbRef } from '../../api/kb/types.gen';
import { Fragment } from 'react';
import type { IconName } from '../ui';
import { useLibrary, useServices } from '../state/context';
import { KIND_ICON } from '../library/materialMeta';

export const scopes = ['All', 'Materials', 'Wiki', 'Study', 'Folders', 'Chats'] as const;
export type MentionScope = typeof scopes[number];
export function inScope(item: MentionOption, scope: MentionScope) {
  if (scope === 'All') { return true; }
  if (scope === 'Study') { return item.group === 'Decks' || item.group === 'Tests'; }
  if (item.meta === 'folder overview') { return scope === 'Folders'; }
  return item.group === scope;
}

export interface MentionOption {
  ref: KbRef;
  at?: number[];
  atSub?: number[];
  icon: IconName;
  meta: string;
  group: 'Decks' | 'Tests' | 'Wiki' | 'Materials' | 'Chats';
}

const PAGE_META = new Map<string, Pick<MentionOption, 'icon' | 'meta'>>(Object.entries({
  concept: { icon: 'concept', meta: 'concept' },
  note: { icon: 'note', meta: 'notes' },
  analysis: { icon: 'analysis', meta: 'analysis' },
  folder: { icon: 'folder', meta: 'folder overview' },
  deck: { icon: 'deck', meta: 'deck' },
  test: { icon: 'test', meta: 'test' },
}));

const PAGE_GROUP = new Map<string, MentionOption['group']>([['deck', 'Decks'], ['test', 'Tests']]);
const GROUP_ORDER: ReadonlyArray<MentionOption['group']> = ['Decks', 'Tests', 'Wiki'];

/**
 * Flatten `/kb/mentions` into one ordered list, the keyboard order: decks and tests first (0.3.1 S12:
 * "@deck, let's review"), then Wiki · Materials · Chats.
 */
export function mentionOptions(res: KbMentions | null,
  material: (id: string) => { icon: IconName; folder: string } | undefined = () => undefined): Array<MentionOption> {
  if (!res) { return []; }
  const pages = res.pages.map((p): MentionOption => ({
    ref: { type: 'page', id: p.id, title: p.title }, icon: PAGE_META.get(p.kind)?.icon ?? 'wiki', meta: PAGE_META.get(p.kind)?.meta ?? 'page',
    group: PAGE_GROUP.get(p.kind) ?? 'Wiki',
  }));
  return [
    ...GROUP_ORDER.flatMap((group) => pages.filter((o) => o.group === group)),
    ...res.materials.map((m): MentionOption => {
      const known = material(m.id);
      return { ref: m, icon: known?.icon ?? 'pdf', meta: known?.folder ?? 'material', group: 'Materials' };
    }),
    ...res.chats.map((c): MentionOption => ({ ref: c, icon: 'chats', meta: 'chat', group: 'Chats' })),
  ];
}

/** Suggestions for `@query`, debounced; stale answers are dropped. */
export function useMentions(query: string | null): { options: Array<MentionOption>; loading: boolean; error: string | null } {
  const { client } = useServices();
  const materials = useLibrary((s) => s.materials);
  const folders = useLibrary((s) => s.folders);
  const lookup = useRef<(id: string) => { icon: IconName; folder: string } | undefined>(() => undefined);
  useLayoutEffect(() => {
    lookup.current = (id) => {
      const m = materials.find((x) => x.id === id);
      if (!m) { return undefined; }
      return { icon: KIND_ICON[m.kind], folder: folders.find((f) => f.id === m.folder_id)?.name ?? 'material' };
    };
  }, [materials, folders]);
  const [lastQuery, setLastQuery] = useState(query);

  const pool = useRef<MentionOption[]>([]);
  const [state, setState] = useState<{ options: Array<MentionOption>; loading: boolean; error: string | null } | null>(null);
  if (lastQuery !== query) { setLastQuery(query); setState(null); }
  useEffect(() => {
    if (query === null) { return undefined; }
    let live = true;
    const timer = window.setTimeout(() => {
      client.call('GET /kb/mentions', { query: { q: query, limit: 50 } }).then(
        (res) => {
          if (!live) { return; }
          const options = mentionOptions(res, lookup.current);
          if (!query) { pool.current = options; setState({ options, loading: false, error: null }); return; }
          const combined = new Map([...options, ...pool.current].map((o) => [o.ref.type + o.ref.id, o]));
          const hits = [...combined.values()].flatMap((x) => {
            const a = fuzzy(query, x.ref.title), b = x.group === 'Materials' ? fuzzy(query, x.meta) : null;
            if (a && (!b || a.s >= b.s * .8)) { return [{ ...x, rank: a.s, at: a.at }]; }
            if (b) { return [{ ...x, rank: b.s * .8, atSub: b.at }]; }
            return options.includes(x) ? [{ ...x, rank: 0 }] : [];
          }).sort((a, b) => b.rank - a.rank);
          const grouped = (['Materials', 'Wiki', 'Decks', 'Tests', 'Chats'] as const)
            .flatMap(group => hits.filter(o => o.group === group));
          setState({ options: grouped, loading: false, error: null });
        },
        () => { if (live) { setState({ options: [], loading: false, error: 'Suggestions couldn’t be loaded.' }); } },
      );
    }, 120);
    return () => { live = false; window.clearTimeout(timer); };
  }, [client, query]);
  return lastQuery === query && state ? state : { options: [], loading: query !== null, error: null };
}

export function MentionPopup({ id, options, active, loading, error, onPick, onHover, onFiles, scope, onScope }: {
  scope: MentionScope;
  onScope: (scope: MentionScope) => void;
  id: string;
  options: Array<MentionOption>;
  active: number;
  loading: boolean;
  error: string | null;
  onPick: (option: MentionOption) => void;
  onFiles?: () => void;
  onHover: (index: number) => void;
}) {
  // Bug 8 (2026-10-26): ↑/↓ move the highlight; the highlighted row stays on screen (as in ⌘K, L5).
  useEffect(() => {
    document.getElementById(`${id}-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [id, active, options]);
  const hasResults = options.length > 0;
  useLayoutEffect(() => {
    if (!hasResults || document.querySelector('.kb-app')?.getAttribute('data-motion') !== 'full') { return; }
    const rows = document.getElementById(id)?.querySelectorAll('.m50__o');
    Array.from(rows ?? []).slice(0, 9).forEach((el, i) => el.animate?.([
      { opacity: 0, transform: 'translateY(5px)', filter: 'blur(3px)' }, { opacity: 1, transform: 'none', filter: 'blur(0)' },
    ], { duration: 380, delay: i * 20, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' }));
  }, [id, hasResults]);
  const current = options[active - (onFiles ? 1 : 0)];
  const known = useLibrary((s) => s.materials.find((m) => m.id === current?.ref.id));
  return (
    <div className="pop m50w" data-testid="mention-popup">
      <div className="m50" role="dialog" aria-label="Reference">
        <div className="m50__sc" role="tablist" aria-label="Look in">
          {scopes.map((value) => <button key={value} type="button" role="tab" tabIndex={-1} aria-selected={value === scope}
            onMouseDown={(event) => event.preventDefault()} onClick={() => onScope(value)}>{value}</button>)}
        </div>
        <div className="m50__body">
          <div id={id} className="m50__list" role="listbox" aria-label="References">
            {error && <p className="m50__none" role="status">{error}</p>}
            {!error && !onFiles && !options.length && <p className="m50__none" role="status">{loading ? 'Looking…' : 'Nothing found. Try fewer letters, or Tab to another kind.'}</p>}
            {onFiles && <button className="m50__o" id={`${id}-0`} role="option" aria-selected={active === 0}
              onMouseDown={(event) => event.preventDefault()} onClick={onFiles} onMouseEnter={() => onHover(0)}>Add files…</button>}
            {options.map((o, position) => {
              const i = position + (onFiles ? 1 : 0);
              const group = o.meta === 'folder overview' ? 'Folders' : o.group;
              return <Fragment key={o.ref.type + o.ref.id}>
                {group !== options[position - 1]?.group && <div className="m50__g">{group}</div>}
                <button id={`${id}-${i}`} role="option" aria-selected={i === active} className="m50__o"
                  onMouseDown={(e) => { e.preventDefault(); onPick(o); }} onMouseEnter={() => onHover(i)}>
                  <span className="m50__w" data-type={o.ref.type}>{o.ref.type === 'page' ? 'Wiki' : o.ref.type === 'chat' ? 'Chat' : 'Material'}</span>
                  <span className="t"><b>{marked(o.ref.title, o.at)}</b><small>{marked(o.meta, o.atSub)}</small></span><kbd>↵</kbd>
                </button>
              </Fragment>;
            })}
          </div>
          <aside className="m50__pv" aria-live="polite">
            {current ? <><span className="m50__pv-k">{current.group}</span><h4>{current.ref.title}</h4>
              <p className="m50__pv-x">{current.meta}</p>
              {known && <p className="m50__pv-f">{known.status}</p>}</> : <p className="m50__pv-none">Nothing to show</p>}
          </aside>
        </div>
        <div className="m50__foot"><span><kbd>↑</kbd><kbd>↓</kbd> choose</span><span><kbd>↵</kbd> add to the message</span>
          <span><kbd>⇥</kbd> {scopes[(scopes.indexOf(scope) + 1) % scopes.length]}</span><span><kbd>esc</kbd></span></div>
      </div>
    </div>
  );
}

function marked(text: string, at?: number[]) {
  if (!at?.length) { return text; }
  const set = new Set(at);
  return text.split('').map((letter, i) => set.has(i) ? <u key={i}>{letter}</u> : letter);
}

/* letters in order; runs and word starts count more; returns score and the matched positions */
function fuzzy(q: string, text: string) {
  if (!q) return { s: 0, at: [] };
  const t = text.toLowerCase(), qq = q.toLowerCase();
  const direct = t.indexOf(qq);
  if (direct >= 0) return { s: 100 - direct * 0.5 + (direct === 0 || /\W/.test(t[direct - 1]!) ? 30 : 0), at: [...Array(qq.length).keys()].map((k) => direct + k) };
  let s = 0, j = 0, prev = -2;
  const at = [];
  for (let i = 0; i < t.length && j < qq.length; i += 1) {
    if (t[i] !== qq[j]) continue;
    s += 4 + (i === prev + 1 ? 6 : 0) + (i === 0 || /\W/.test(t[i - 1]!) ? 5 : 0);
    at.push(i); prev = i; j += 1;
  }
  return j === qq.length ? { s: s - at[0]! * 0.2, at } : null;
}

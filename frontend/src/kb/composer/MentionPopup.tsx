import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KbMentions, KbRef } from '../../api/kb/types.gen';
import { Icon } from '../ui';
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
  const [state, setState] = useState<{ options: Array<MentionOption>; loading: boolean; error: string | null } | null>(null);
  if (lastQuery !== query) { setLastQuery(query); setState(null); }
  useEffect(() => {
    if (query === null) { return undefined; }
    let live = true;
    const timer = window.setTimeout(() => {
      client.call('GET /kb/mentions', { query: { q: query, limit: 50 } }).then(
        (res) => { if (live) { setState({ options: mentionOptions(res, lookup.current), loading: false, error: null }); } },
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
  return (
    <div className="kb-mentions" role="dialog" aria-label="Reference" data-testid="mention-popup">
      <div className="kb-mention-scopes" role="tablist" aria-label="Look in">
        {scopes.map((value) => <button key={value} type="button" role="tab" tabIndex={-1} aria-selected={value === scope}
          onMouseDown={(event) => event.preventDefault()} onClick={() => onScope(value)}>{value}</button>)}
      </div>
      {error && <p className="kb-mentions__note" role="status">{error}</p>}
      {!error && !onFiles && options.length === 0 && (
        <p className="kb-mentions__note" role="status">{loading ? 'Looking…' : 'Nothing found. Try fewer letters, or Tab to another kind.'}</p>
      )}
      <ul id={id} role="listbox" aria-label="References" className="kb-mentions__list">
        {onFiles && <li id={`${id}-0`} role="option" aria-selected={active === 0}
          className={`kb-mentions__item${active === 0 ? ' is-active' : ''}`}
          onMouseDown={(event) => event.preventDefault()} onClick={onFiles} onMouseEnter={() => onHover(0)}>
          <Icon name="upload" size={14} />Add files…
        </li>}
        {options.map((o, position) => {
          const i = position + (onFiles ? 1 : 0);
          const head = o.group !== options[position - 1]?.group ? o.group : null;
          return (
            <li key={`${o.ref.type}-${o.ref.id}`} role="presentation">
              {head && <div className="kb-mentions__group" role="presentation">{head}</div>}
              <div id={`${id}-${i}`} role="option" aria-selected={i === active} className={`kb-mentions__item${i === active ? ' is-active' : ''}`}
                onMouseDown={(e) => { e.preventDefault(); onPick(o); }} onMouseEnter={() => onHover(i)}>
                <Icon name={o.icon} size={14} />
                <span className="kb-mentions__title">{o.ref.title}</span>
                <span className="kb-mentions__meta">{o.meta}</span>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="kb-mentions__help">↑ ↓ choose · Enter add to the message · Tab change kind · Esc close</div>
    </div>
  );
}

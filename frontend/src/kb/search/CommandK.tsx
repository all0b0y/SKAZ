import { chatDirectory } from '../state/bbChatDirectory';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { KbChatSummary, KbSearchResults } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { Icon, Modal } from '../ui';
import type { IconName } from '../ui';
import { KIND_ICON } from '../library/materialMeta';
import { Highlight, Snippet } from '../ui/Highlight';
import { clock, shortTime } from '../ui/time';
import { useAgents, useServices, useUi } from '../state/context';
import { openTarget } from '../state/document';
import type { DocRef } from '../state/document';
import { agentOf } from '../state/agents';
import type { AgentChoice } from '../state/chats';
import { disabledModelReason } from '../state/modelAvailability';
import { AgentPicker } from '../composer/AgentPicker';
import { useAgentChoice } from '../composer/Composer';
import { AgentFix } from '../chat/AgentFix';
import { useLoad } from '../document/useLoad';
import type { SettingsSection } from '../state/ui';

export type Tab = 'all' | 'wiki' | 'materials' | 'chats' | 'study' | 'settings';

export interface Hit {
  key: string;
  section: Exclude<Tab, 'all'>;
  icon: IconName;
  title: string;
  titleParts?: KbSearchResults['materials'][number]['snippet'];
  snippet: KbSearchResults['blocks'][number]['snippet'] | null;
  meta: string;
  open: { doc: DocRef } | { chat: string } | { run: () => void };
}

const PAGE_ICON = new Map<string, IconName>([['concept', 'concept'], ['note', 'note'], ['analysis', 'analysis'], ['folder', 'folder']]);
const PAGE_KIND = new Map([['concept', 'concept'], ['note', 'notes'], ['analysis', 'analysis'], ['folder', 'folder overview']]);

/** Wiki · Materials · Chats hits in one list; a page hit and its blocks are one row. */
export function toHits(res: KbSearchResults | null, chats: Array<KbChatSummary> | null): Array<Hit> {
  const out: Array<Hit> = [];
  if (res) {
    const pages = new Set<string>();
    for (const p of res.pages) {
      const best = res.blocks.find((b) => b.page_id === p.id);
      pages.add(p.id);
      out.push({ key: `p-${p.id}`, section: 'wiki', icon: PAGE_ICON.get(p.kind) ?? 'wiki', title: p.title, snippet: best?.snippet ?? null,
        meta: [PAGE_KIND.get(p.kind), p.matched_alias ? `also “${p.matched_alias}”` : ''].filter(Boolean).join(' · '),
        open: { doc: { type: 'page', id: p.id, block_id: best?.block_id } } });
    }
    for (const b of res.blocks) {
      if (pages.has(b.page_id)) {
        continue;
      }
      pages.add(b.page_id);
      out.push({ key: `b-${b.page_id}-${b.block_id}`, section: 'wiki', icon: PAGE_ICON.get(b.page_kind) ?? 'wiki', title: b.page_title, snippet: b.snippet,
        meta: PAGE_KIND.get(b.page_kind) ?? 'page', open: { doc: { type: 'page', id: b.page_id, block_id: b.block_id } } });
    }
    const mats = new Set<string>();
    for (const m of res.materials ?? []) {
      const best = res.fragments.find((f) => f.material_id === m.id);
      const location = best && best.start_ms !== null ? clock(best.start_ms)
        : best && best.page !== null ? `p. ${best.page}` : '';
      mats.add(m.id);
      out.push({ key: `m-${m.id}`, section: 'materials', icon: KIND_ICON[m.kind], title: m.title, titleParts: m.snippet, snippet: best?.snippet ?? null,
        meta: [m.folder_name, location].filter(Boolean).join(' · '), open: { doc: { type: 'material', id: m.id, seg: best?.seg } } });
    }
    for (const f of res.fragments) {
      const key = `f-${f.material_id}-${f.seg}`;
      if (mats.has(f.material_id)) {
        continue;
      }
      mats.add(f.material_id);
      out.push({ key, section: 'materials', icon: KIND_ICON[f.material_kind], title: f.material_title, snippet: f.snippet,
        meta: f.start_ms !== null ? clock(f.start_ms) : f.page !== null ? `p. ${f.page}` : '', open: { doc: { type: 'material', id: f.material_id, seg: f.seg } } });
    }
  }
  for (const c of chats ?? []) {
    out.push({ key: `c-${c.id}`, section: 'chats', icon: 'chats', title: c.title, snippet: c.last_preview ? [{ text: c.last_preview, match: false }] : null,
      meta: [c.pinned ? 'pinned' : '', shortTime(c.updated_at)].filter(Boolean).join(' · '), open: { chat: c.id } });
  }
  return out;
}

const SECTION_LABEL: Record<Exclude<Tab, 'all'>, string> = {
  wiki: 'Wiki', materials: 'Materials', chats: 'Chats', study: 'Study', settings: 'Settings',
};
const SETTINGS: Array<[SettingsSection, string]> = [
  ['conn', 'Agents and providers'], ['rec', 'Recording and speech'], ['skills', 'Tools and skills'],
  ['look', 'Appearance'], ['privacy', 'Privacy'], ['me', 'ME Graph'], ['wiki', 'Wiki'],
];
const TABS: Array<Tab> = ['all', 'wiki', 'materials', 'study', 'chats', 'settings'];
const PER_SECTION = 3;

/**
 * ⌘K (decision 29, v16): modal at the top; All / Wiki / Materials / Chats with counts, three per
 * section in "All"; matches highlighted; Enter opens, ⌘Enter asks the agent; "Ask agent" is the
 * last row. Searches `/kb/search` and `/kb/chats?q=` together.
 */
export function CommandK() {
  const { client, ui, chats, bridge, prefs, recording } = useServices();
  const defaultChoice = useAgentChoice(null);
  const [askChoice, setAskChoice] = useState<AgentChoice | null>(null);
  const choice = askChoice ?? defaultChoice;
  const agents = useAgents((st) => st.agents);
  const agent = choice ? agentOf(agents, choice.engine) : undefined;
  const agentReady = agent?.state === 'ready';
  const unavailable = `${agent?.name ?? 'The agent'} can’t answer now${agent?.reason ? `: ${agent.reason}` : '.'}`;
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<{ text: string; choose?: boolean } | null>(null);
  const askGeneration = useRef(0);
  const open = useUi((s) => s.searchOpen);
  const [q, setQ] = useState('');
  const [tab, setTab] = useState<Tab>('all');
  const [res, setRes] = useState<KbSearchResults | null>(null);
  const [chatHits, setChatHits] = useState<Array<KbChatSummary> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  /** The query the shown results answer; "Nothing found" only for that one (QA E8). */
  const [answered, setAnswered] = useState<string | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();

  const searchText = q.trim();
  const [previous, setPrevious] = useState(() => ({ open, searchText }));
  if (previous.open !== open || previous.searchText !== searchText) {
    setPrevious({ open, searchText });
    setLoading(open && Boolean(searchText));
    setRes(null); setChatHits(null); setAnswered(null); setActiveKey(null); setError(null);
    if (!open) {
      setQ(''); setTab('all');
      setAskError(null); setAskChoice(null); setAsking(false);
    }
  }

  useEffect(() => {
    if (!open) { askGeneration.current += 1; }
  }, [open]);

  useEffect(() => {
    if (!open || !searchText) { return undefined; }
    const query = searchText;
    let live = true;
    const failed = (reason: unknown) => { if (live) { setError(errorText(reason)); } };
    const t = window.setTimeout(() => {
      // Publish either section immediately. Only an empty state has to wait for both.
      void Promise.all([
        client.call('GET /kb/search', { query: { q: query, limit: 20 } })
          .then((value) => { if (live) { setRes(value); } }, failed),
        chatDirectory(client, bridge.bbChat, { query, limit: 20 })
          .then((value) => { if (live) { setChatHits(value); } }, failed),
      ]).then(() => {
        if (!live) { return; }
        setLoading(false);
        setAnswered(query);
      });
    }, 100);
    return () => { live = false; window.clearTimeout(t); };
  }, [bridge.bbChat, client, searchText, open]);

  const [recent, remember] = useState<Array<string>>([]);
  const suggestions = useLoad(open && !searchText ? 'suggestions' : null, () =>
    client.call('GET /kb/mentions', { query: { limit: 4 } }));
  const hits = useMemo(() => toHits(res, chatHits).map((hit): Hit => {
    if (!('doc' in hit.open) || hit.open.doc.type !== 'page') { return hit; }
    const id = hit.open.doc.id;
    const kind = res?.pages.find((p) => p.id === id)?.kind ?? res?.blocks.find((b) => b.page_id === id)?.page_kind;
    return kind === 'deck' || kind === 'test' ? { ...hit, section: 'study', meta: kind } : hit;
  }), [res, chatHits]);
  const shortcuts: Array<Hit> = [];
  const command = (title: string, section: Hit['section'], meta: string, run: () => void, icon: IconName) => {
    shortcuts.push({ key: 'jump-' + title, title, section, icon, snippet: null, meta, open: { run } });
  };
  if (!searchText) {
    for (const q of recent) { command(q, 'chats', 'Recent search', () => setQ(q), 'search'); }
    command('New chat', 'chats', 'Start with your focus', () => {
      chats.getState().open(null); prefs.getState().set({ section: 'chats' }); ui.getState().showCenter('chat');
    }, 'newChat');
    command('Due cards', 'study', 'Study', () => prefs.getState().set({ section: 'study', sideOpen: true }), 'deck');
    command('Decisions waiting', 'chats', 'Inbox', () => prefs.getState().set({ section: 'notifications', sideOpen: true }), 'bell');
    command('Record a lecture', 'materials', 'Save to Materials', () => void recording.getState().start(), 'mic');
    for (const p of suggestions.state.value?.pages ?? []) {
      shortcuts.push({ key: 'page-' + p.id, title: p.title, section: p.kind === 'deck' || p.kind === 'test' ? 'study' : 'wiki',
        snippet: null, meta: p.kind, icon: 'wiki', open: { doc: { type: 'page', id: p.id } } });
    }
    for (const m of suggestions.state.value?.materials ?? []) {
      shortcuts.push({ key: 'material-' + m.id, title: m.title, section: 'materials', snippet: null, meta: 'Material',
        icon: 'materials', open: { doc: { type: 'material', id: m.id } } });
    }
  }
  if (tab === 'settings' || searchText) {
    for (const [section, title] of SETTINGS) {
      if (title.toLowerCase().includes(searchText.toLowerCase())) {
        command(title, 'settings', 'Settings', () => ui.getState().openSettings(section), 'settings');
      }
    }
  }
  const results = [...hits, ...shortcuts];
  const counts: Record<Tab, number> = {
    wiki: Math.max(0, (res?.counts?.wiki ?? hits.filter((h) => h.section === 'wiki' || h.section === 'study').length)
      - hits.filter((h) => h.section === 'study').length),
    study: hits.filter((h) => h.section === 'study').length,
    settings: shortcuts.filter((h) => h.section === 'settings').length,
    materials: res?.counts?.materials ?? hits.filter((h) => h.section === 'materials').length,
    chats: chatHits?.length ?? 0,
    all: 0,
  };
  counts.all = counts.wiki + counts.materials + counts.chats + counts.study + counts.settings;
  const capped = (tabName: Tab) => tabName === 'all'
    ? counts.wiki >= 1000 || counts.materials >= 1000
    : tabName !== 'chats' && counts[tabName] >= 1000;
  const shown = tab === 'all'
    ? searchText ? TABS.slice(1).flatMap((s) => results.filter((h) => h.section === s).slice(0, PER_SECTION)) : shortcuts
    : results.filter((h) => h.section === tab);
  const query = q.trim();
  const rows = shown.length + Number(Boolean(query));
  // Late-arriving sections may insert rows ahead of the current keyboard selection.
  const active = activeKey === 'ask' ? shown.length : Math.max(0, shown.findIndex((h) => h.key === activeKey));
  const preview = shown[active];
  const setActive = (index: number) => setActiveKey(shown[index]?.key ?? 'ask');

  const close = () => { askGeneration.current++; ui.getState().setSearchOpen(false); };
  const openHit = (hit: Hit) => {
    if ('run' in hit.open) {
      if (hit.meta !== 'Recent search') { close(); }
      hit.open.run();
      return;
    }
    if (query) { remember((items) => [query, ...items.filter((v) => v !== query)].slice(0, 3)); }
    close();
    if ('chat' in hit.open) {
      chats.getState().open(hit.open.chat);
      ui.getState().showCenter('chat');
    } else {
      ui.getState().openDocument(hit.open.doc);
    }
  };
  // ⌘K → Ask (QA D2/D3/A22): the question goes, exactly as the row shows it, to a NEW chat. It never
  // passes through the message field, so a draft there is neither mixed in nor sent, and stays where
  // it was. If the agent can't answer, nothing is sent: the reason and its fix are shown here and the
  // question stays in the search field.
  const ask = async () => {
    if (!query || asking) {
      return;
    }
    const disabled = disabledModelReason(agent, choice?.model);
    if (disabled) { setAskError({ text: disabled, choose: true }); return; }
    if (!agentReady) { setAskError({ text: unavailable }); return; }
    const generation = ++askGeneration.current;
    setAsking(true);
    setAskError(null);
    const doc = openTarget(ui.getState());
    const context = doc ? (doc.type === 'page' ? { open_page_id: doc.id } : { open_material_id: doc.id }) : {};
    const res = await chats.getState().send({ text: query, mentions: [], quotes: [], attachments: [] }, context, {
      newChat: true, deferOpen: true, initialAgent: choice,
    });
    if (generation !== askGeneration.current) { return; }
    setAsking(false);
    if (!res.ok) {
      setAskError(res.policyRefused ? { text: res.error, choose: true } : { text: `Couldn’t ask: ${res.error}` });
      return;
    }
    close();
    chats.getState().open(res.value);
    ui.getState().showCenter('chat');
  };

  // L5: the highlighted row is always on screen while ↑/↓ move through a long list.
  useEffect(() => {
    if (!open || !rows) {
      return;
    }
    const row = document.getElementById(`${listId}-${active}`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [open, rows, active, listId]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== inputRef.current) { return; }
    if (event.key === 'ArrowDown' && rows) { event.preventDefault(); setActive((active + 1) % rows); }
    else if (event.key === 'ArrowUp' && rows) { event.preventDefault(); setActive((active - 1 + rows) % rows); }
    else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void ask(); }
    else if (event.key === 'Enter' && rows) {
      event.preventDefault();
      const hit = shown[active];
      if (hit) {
        openHit(hit);
      } else {
        void ask();
      }
    } else if (event.key === 'Tab' && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      const i = TABS.indexOf(tab);
      const nextTab = TABS[(i + (event.shiftKey ? TABS.length - 1 : 1)) % TABS.length];
      if (nextTab) { setTab(nextTab); }
      setActiveKey(null);
    }
  };

  return (
    <Modal open={open} onClose={close} title="Search" bare className="kb-search" testId="search" pane="search" initialFocusRef={inputRef}>
      <div className="kb-search__wrap" onKeyDown={onKeyDown}>
        <div className="kb-search__field">
          <Icon name="search" size={16} />
          <input ref={inputRef} className="kb-search__input" type="text" maxLength={500} role="combobox" aria-expanded={rows > 0} aria-controls={listId}
            aria-activedescendant={rows ? `${listId}-${active}` : undefined} aria-label="Search the wiki, materials and chats"
            placeholder="Search the library — or ask it" readOnly={asking} value={q}
            onChange={(e) => { setQ(e.target.value); setAskError(null); }} />
          <kbd className="kb-kbd">esc</kbd>
        </div>
        <div className="kb-search__tabs" role="tablist" aria-label="Sections">
          {TABS.map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} tabIndex={-1} className={`kb-search__tab${tab === t ? ' is-on' : ''}`}
              onClick={() => { setTab(t); setActiveKey(null); inputRef.current?.focus(); }}>
              {t === 'all' ? 'All' : SECTION_LABEL[t]}{query && <span className="kb-search__count">{counts[t]}{capped(t) && '+'}</span>}
            </button>
          ))}
        </div>
        <div className="kb-search__panes">
        <div className="kb-search__results">
          {!query && <p className="kb-search__hint">{recent.length && tab === 'all' ? 'Recent' : 'Jump to'}</p>}
          {query && error && <p className="kb-inline-error kb-inline-error--flat" role="alert">Search: {error}</p>}
          {/* L1: a failing full-text index is not "nothing found": say so, the titles still match. */}
          {query && res?.degraded && !error && (
            <p className="kb-inline-error kb-inline-error--flat" role="alert">
              Searching inside texts isn’t available right now; only titles were searched. Open the logs if this keeps happening.
            </p>
          )}
          {query && !loading && answered === query && shown.length === 0 && !error && !res?.degraded && <p className="kb-search__hint">Nothing found for “{query}”.</p>}
          <ul id={listId} role="listbox" aria-label="Results" className="kb-search__list">
            {shown.map((h, i) => {
              const head = query && tab === 'all' && h.section !== shown[i - 1]?.section ? h.section : null;
              return (
                <li key={h.key} role="presentation">
                  {head && (
                    <div className="kb-search__section" role="presentation">
                      <span>{SECTION_LABEL[head]}</span>
                      <button type="button" tabIndex={-1} className="kb-search__all" onClick={() => { setTab(head); setActiveKey(null); inputRef.current?.focus(); }}>
                        all <Icon name="chevronRight" size={12} />
                      </button>
                    </div>
                  )}
                  <div id={`${listId}-${i}`} role="option" aria-selected={i === active} className={`kb-search__row${i === active ? ' is-active' : ''}`}
                    onMouseEnter={() => setActive(i)} onClick={() => openHit(h)}>
                    <span className="kb-search__icon" aria-hidden="true"><Icon name={h.icon} size={14} /></span>
                    <span className="kb-search__main">
                      <span className="kb-search__title">{h.titleParts?.length
                        ? <Snippet parts={h.titleParts} /> : <Highlight text={h.title} query={query} />}</span>
                      {h.snippet && <span className="kb-search__snippet"><Snippet parts={h.snippet} /></span>}
                    </span>
                    <span className="kb-search__meta">{h.meta}</span>
                  </div>
                </li>
              );
            })}
            {query && (
              <li role="presentation">
                <div id={`${listId}-${shown.length}`} role="option" aria-selected={active === shown.length}
                  className={`kb-search__row kb-search__row--ask${active === shown.length ? ' is-active' : ''}`}
                  onMouseEnter={() => setActive(shown.length)} onClick={() => void ask()} aria-busy={asking || undefined}>
                  <span className="kb-search__icon" aria-hidden="true"><Icon name="askAgent" size={14} /></span>
                  <span className="kb-search__main"><span className="kb-search__title">Ask the agent: “{query}”</span></span>
                  <span className="kb-search__meta">in a new chat</span>
                  <kbd className="kb-kbd">⌘↵</kbd>
                </div>
                {askError && (
                  <p className="kb-inline-error kb-inline-error--flat kb-search__askerror" role="alert">
                    {askError.text}{askError.text === unavailable && <> <AgentFix agent={agent} onOpen={close} /></>}
                  </p>
                )}
              </li>
            )}
          </ul>
          {(askError?.choose || askChoice) && (
            <AgentPicker choice={choice} existingChat={false} onChoose={(selected) => {
              setAskChoice(selected); setAskError(null); inputRef.current?.focus();
            }} settings={{ menuLabel: 'Search agent and model', buttonLabel: 'Choose another agent',
              buttonText: askChoice ? (agent?.models.find((m) => m.id === askChoice.model)?.name ?? agent?.name ?? 'Choose another agent')
                : 'Choose another agent', buttonEngine: askChoice?.engine ?? null, testId: 'search-agent-picker' }} />
          )}
        </div>
        <div className="kb-search__preview" aria-hidden="true">
          <p>{preview?.meta || 'Ask your library'}</p>
          <strong>{preview?.title ?? query}</strong>
          {preview?.snippet && <p><Snippet parts={preview.snippet} /></p>}
        </div>
        </div>
        <footer className="kb-search__keys" aria-hidden="true">
          <span><kbd className="kb-kbd">↑↓</kbd>choose</span>
          <span><kbd className="kb-kbd">↵</kbd>open</span>
          <span><kbd className="kb-kbd">⌘↵</kbd>ask the agent</span>
          <span><kbd className="kb-kbd">⇥</kbd>section</span>
        </footer>
      </div>
    </Modal>
  );
}

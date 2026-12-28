import { PaperIcon } from '../paper/Icon';
import { isElement, isNode } from '../../lib/isDom';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Popover } from '../ui/Popover';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import type { KbPageRef, KbRef } from '../../api/kb/types.gen';
import { useLoad } from '../document/useLoad';
import { errorText } from '../api/client';
import type { KbClient } from '../api/client';
import { chatSearchRules, resetChatSearchRules, saveChatSearchRules, saveSearchSettings } from '../api/searchRules';
import type { KbChatSearchRules, KbSourceRef } from '../api/searchRules';
import { useLibrary, useServices } from '../state/context';
import { Button, Icon, Switch } from '../ui';
import { full, fullSettings, OnlySitesNote, SEARCH_SETTINGS_CHANGED, SiteList, searchSettingsChanged, searchSettingsStore } from './sites';
import type { SearchSettings, WebRules } from './sites';

/**
 * N7 · «Search & sources» of one chat, from the message field (no separate window, decision 2 revised):
 * a button in the field's bar opens a panel above it. It starts from Settings → Search; the chat may
 * pick its library sources (All / Only these, and what is excluded) and Never sites. With global Beta
 * search features enabled, Only these sites and Prefer also appear. Reset to Settings · Save as global
 * (web lists only) · Save. The button shows active chat differences; clicking it turns the globe once.
 */

/** Ask the panel of a chat to open (the chat overview's «Edit»). */
export const OPEN_SEARCH_PANEL = 'kb:search-panel';
export function openSearchPanel(chatId: string) {
  window.dispatchEvent(new CustomEvent(OPEN_SEARCH_PANEL, { detail: { chatId } }));
}
/** The chat's rules changed (the panel saved; the overview excluded something): readers load them again. */
export const SEARCH_RULES_CHANGED = 'kb:search-rules-changed';
export function searchRulesChanged(chatId: string) {
  window.dispatchEvent(new CustomEvent(SEARCH_RULES_CHANGED, { detail: { chatId } }));
}

function eventChatId(event: Event): string | undefined {
  const detail = 'detail' in event ? event.detail : undefined;
  if (typeof detail === 'object' && detail !== null && 'chatId' in detail && typeof detail.chatId === 'string') {
    return detail.chatId;
  }
  return undefined;
}

/**
 * The chat's rules, shared by every reader of one window (the button, the overview, each answer's
 * check) — one request per chat, again after a change from the panel or the overview.
 */
const ruleCaches = new WeakMap<KbClient, StoreApi<Record<string, KbChatSearchRules | null>>>();
const inflight = new WeakMap<KbClient, Map<string, Promise<void>>>();

function cacheOf(client: KbClient) {
  let store = ruleCaches.get(client);
  if (!store) {
    store = createStore<Record<string, KbChatSearchRules | null>>(() => ({}));
    ruleCaches.set(client, store);
    inflight.set(client, new Map());
  }
  return store;
}

function loadRules(client: KbClient, chatId: string, force = false): void {
  const store = cacheOf(client);
  const running = inflight.get(client);
  if (!running) { throw new Error('Search rules cache is missing its request map'); }
  if (running.has(chatId) || (!force && chatId in store.getState())) {
    return;
  }
  const job = chatSearchRules(client, chatId).then(
    (rules) => store.setState({ [chatId]: rules }),
    () => store.setState({ [chatId]: null }),
  ).finally(() => running.delete(chatId));
  running.set(chatId, job);
}

export function useChatSearchRules(chatId: string | null): [KbChatSearchRules | null, (next: KbChatSearchRules) => void] {
  const { client } = useServices();
  const store = cacheOf(client);
  const rules = useStore(store, (s) => (chatId ? s[chatId] ?? null : null));
  useEffect(() => {
    if (!chatId) {
      return undefined;
    }
    loadRules(client, chatId);
    const changed = (e: Event) => { if (eventChatId(e) === chatId) { loadRules(client, chatId, true); } };
    const settings = () => loadRules(client, chatId, true);
    window.addEventListener(SEARCH_RULES_CHANGED, changed);
    window.addEventListener(SEARCH_SETTINGS_CHANGED, settings);
    return () => {
      window.removeEventListener(SEARCH_RULES_CHANGED, changed);
      window.removeEventListener(SEARCH_SETTINGS_CHANGED, settings);
    };
  }, [client, chatId]);
  const set = useCallback((next: KbChatSearchRules) => { if (chatId) { store.setState({ [chatId]: next }); } }, [store, chatId]);
  return [rules, set];
}

type Mode = NonNullable<KbChatSearchRules['mode']>;
type Web = NonNullable<KbChatSearchRules['web_mode']>;
type Time = NonNullable<KbChatSearchRules['time_window']>;
const modeOrder: ReadonlyArray<Mode> = ['library', 'materials', 'wiki', 'agent'];
const modes = { library: 'Library', materials: 'Materials', wiki: 'Wiki', agent: 'Agent' };
const defaultFocus = { mode: 'library', web_mode: 'ask', time_window: 'any' } as const;
function compatible(mode: Mode, source: KbSourceRef) {
  return mode === 'library' || (mode === 'wiki' ? source.kind === 'page' : mode === 'materials' && source.kind !== 'page');
}

interface Draft {
  mode: Mode;
  web_mode: Web;
  time_window: Time;
  web: WebRules;
  sourcesOnly: boolean;
  sources: Array<KbSourceRef>;
  excluded: Array<KbSourceRef>;
}

function draftOf(rules: KbChatSearchRules): Draft {
  const settings = full(rules.settings);
  const own = rules.web ? full(rules.web) : null;
  return {
    mode: rules.mode ?? 'library', web_mode: rules.web_mode ?? 'ask', time_window: rules.time_window ?? 'any',
    web: own ?? { ...settings, never: [] },
    sourcesOnly: rules.sources_only,
    sources: rules.sources,
    excluded: rules.excluded,
  };
}

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((x, i) => x === b[i]);
function webDiffers(draft: WebRules, settings: WebRules): boolean {
  return draft.never.length > 0 || draft.only_on !== settings.only_on || !sameList(draft.only, settings.only) || !sameList(draft.prefer, settings.prefer);
}
function visibleWebDiffers(draft: WebRules, settings: SearchSettings): boolean {
  return settings.beta ? webDiffers(draft, settings) : draft.never.length > 0;
}

/** A draft follows current Settings until it explicitly overrides them; never invent a chat id. */
export function newChatRules(settings: SearchSettings, changes: KbChatSearchRules | null): KbChatSearchRules {
  let own = changes?.web ? full(changes.web) : null;
  if (own) {
    own = { ...own, never: own.never.filter((site) => !settings.never.includes(site)) };
    if (!webDiffers(own, settings)) {
      own = null;
    }
  }
  const lists = own ?? settings;
  const initial = changes ?? settings.focus;
  const sources = initial?.sources ?? [];
  const excluded = initial?.excluded ?? [];
  const sourcesOnly = initial?.sources_only ?? false;
  const mode = initial?.mode ?? 'library';
  const web_mode = initial?.web_mode ?? 'ask';
  const time_window = initial?.time_window ?? 'any';
  const changed = own && visibleWebDiffers(own, settings);
  const label = sourcesOnly ? `Only these · ${sources.length}`
    : excluded.length ? `${excluded.length} excluded` : changed ? 'Changed' : null;
  return { mode, web_mode, time_window, settings, web: own, active: {
    ...(web_mode === 'off' && { web_off: true }), time_window, never: [...new Set([...settings.never, ...(own?.never ?? [])])],
    ...(settings.beta && lists.only_on && !lists.only.length && { only_empty: true }),
    settings_never: settings.never, only: settings.beta && lists.only_on ? lists.only : [], prefer: settings.beta ? lists.prefer : [],
    origin: own ? 'chat' : 'settings', everywhere_once: false }, sources_only: sourcesOnly, sources,
    excluded, everywhere_once: false, differs: label !== null, label, sources_since: null };
}

/** Inherited web limits are visible, but do not make a chat differ from Settings. */
function buttonLabel(rules: KbChatSearchRules | null) {
  if (!rules) { return null; }
  const web = full(rules.web ?? rules.settings);
  if (!rules.settings.beta || !web.only_on) { return rules.label; }
  const count = web.only.length;
  const scope = count ? `Only ${count} ${count === 1 ? 'site' : 'sites'}` : 'Web blocked';
  const library = rules.sources_only ? `Library · ${rules.sources.length}`
    : rules.excluded.length ? `${rules.excluded.length} excluded` : null;
  return library ? `${library} / ${scope}` : scope;
}

const hints: Record<Mode, string> = {
  library: 'Ask your library · @ to reference · / for tools',
  materials: 'Ask your materials — answers quote pages and timestamps',
  wiki: 'Ask your wiki — concepts, notes and comparisons',
  agent: 'Ask the agent — the library stays out of this chat',
};

export function useComposerFocus(chatId: string | null) {
  const { client, chats } = useServices();
  const [savedRules, setRules] = useChatSearchRules(chatId);
  const draftRules = useStore(chats, (s) => s.draftSearchRules);
  const settings = useStore(searchSettingsStore(client), (s) => s.rules);
  const settingsError = useStore(searchSettingsStore(client), (s) => s.error);
  useEffect(() => { if (!chatId) { void searchSettingsStore(client).getState().load(); } }, [client, chatId]);
  const rules = useMemo(() => chatId ? savedRules : settings ? newChatRules(settings, draftRules) : null,
    [chatId, savedRules, settings, draftRules]);
  return { chatId, rules, settingsError, setRules, placeholder: hints[rules?.mode ?? 'library'] };
}

export function ChatSearchButton({ focus }: { focus: ReturnType<typeof useComposerFocus> }) {
  const { client, chats } = useServices();
  const { chatId, rules, settingsError, setRules } = focus;
  const [open, setOpen] = useState(false);
  const [previousChat, setPreviousChat] = useState(chatId);
  if (previousChat !== chatId) { setPreviousChat(chatId); setOpen(false); }
  const button = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const ask = (e: Event) => {
      if (eventChatId(e) !== chatId) {
        return;
      }
      setOpen(true);
    };
    window.addEventListener(OPEN_SEARCH_PANEL, ask);
    return () => window.removeEventListener(OPEN_SEARCH_PANEL, ask);
  }, [chatId]);
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target;
      if (!isNode(target) || button.current?.contains(target) || panel.current?.contains(target)) {
        return;
      }
      if (isElement(target) && target.closest('.kb-modal-layer')) {
        return;
      }
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [open]);

  // Named without «sources»: the answer's own «Sources» buttons keep their name to themselves.
  const label = buttonLabel(rules);
  const name = label ? `Search rules for this chat: ${label}` : 'Search rules for this chat';
  return (
    <>
      <button ref={button} type="button" className="cmp-focus" aria-label={name} title="Focus — what this chat answers from"
        data-narrowed={rules?.sources_only || (rules?.mode && rules.mode !== 'library') || undefined} aria-expanded={open} aria-haspopup="dialog"
        onClick={() => { setOpen((v) => !v); }}>
        <PaperIcon name="focus" />
        <span>{rules?.mode === 'agent' ? 'No library'
          : rules?.sources_only && rules.sources[0]?.title && !label?.includes(' / ') ? rules.sources[0].title + (rules.sources.length > 1 ? ' +' + (rules.sources.length - 1) : '')
            : label ?? modes[rules?.mode ?? 'library']}</span>
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={button} className="fpw" placement="top-start"
        label="Focus" width={540} scope="window">
      {open && rules && (
        <SearchPanel chatId={chatId} rules={rules} panelRef={panel} onSaved={(next) => {
          if (chatId) { setRules(next); searchRulesChanged(chatId); }
          else {
            chats.getState().setDraftSearchRules(next);
          }
        }} onClose={() => { setOpen(false); button.current?.focus(); }} />
      )}
      {open && !chatId && !rules && (
        <div ref={panel} className="kb-spanel" role="dialog" aria-label="Search and sources for this chat">
          <p role={settingsError ? 'alert' : 'status'}>{settingsError ?? 'Loading search settings…'}</p>
          {settingsError && <Button size="sm" onClick={() => void searchSettingsStore(client).getState().load()}>Try again</Button>}
          <Button size="sm" onClick={() => { setOpen(false); button.current?.focus(); }}>Close</Button>
        </div>
      )}
      </Popover>
    </>
  );
}

function SearchPanel({ chatId, rules, panelRef, onSaved, onClose }: {
  chatId: string | null; rules: KbChatSearchRules; panelRef: { current: HTMLDivElement | null };
  onSaved: (rules: KbChatSearchRules) => void; onClose: () => void;
}) {
  const { client } = useServices();
  // Only override fields the user edited. Restoring global lists must keep unsaved library and site
  // choices, and saving a library-only edit must not pin a copy of Settings onto this chat.
  const [edits, setEdits] = useState<Partial<Omit<Draft, 'web'>> & { web?: Partial<WebRules> }>({});
  const draft = useMemo(() => {
    const original = draftOf(rules);
    return { ...original, ...edits, web: { ...original.web, ...edits.web } };
  }, [rules, edits]);
  const webTouched = !!edits.web;
  const [busy, setBusy] = useState<'save' | 'global' | 'reset' | 'enable' | 'default' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const panel = panelRef;
  useEffect(() => { panel.current?.focus(); }, [panel]);

  const settings = fullSettings(rules.settings);
  const materialCount = useLibrary((s) => s.materialTotal);
  const libraryId = useLibrary((s) => s.library?.library_id);
  const { state: counts } = useLoad(libraryId ?? 'wiki', () => client.call('GET /kb/wiki/catalog/counts'));
  const pages = counts.value ? Object.values(counts.value).reduce((sum, n) => sum + n, 0) : undefined;
  const totals = { library: pages === undefined ? undefined : pages + materialCount, materials: materialCount, wiki: pages, agent: 0 };
  const detail = (mode: Mode, count?: number) => {
    if (mode === 'agent') { return 'Web only'; }
    if (count === undefined) { return mode === 'library' ? 'Materials and wiki' : 'Wiki pages'; }
    const noun = mode === 'library' ? 'item' : mode === 'materials' ? 'material' : 'page';
    return count + ' ' + noun + (count === 1 ? '' : 's');
  };
  const changed = draft.mode !== 'library' || draft.web_mode !== 'ask' || draft.time_window !== 'any' || draft.sourcesOnly || draft.excluded.length > 0 || visibleWebDiffers(draft.web, settings);
  const set = (patch: Partial<Omit<Draft, 'web'>>) => setEdits((d) => ({ ...d, ...patch }));
  const setWeb = (patch: Partial<WebRules>) => setEdits((d) => ({ ...d, web: { ...d.web, ...patch } }));
  const enableLists = async () => {
    const store = searchSettingsStore(client);
    setBusy('enable');
    setError(null);
    try {
      await store.getState().save({ beta: true });
      setError(store.getState().error);
    } finally {
      setBusy(null);
    }
  };

  const run = async (kind: 'save' | 'global' | 'reset' | 'default') => {
    if (kind !== 'reset' && panel.current
      && !Array.from(panel.current.querySelectorAll<HTMLInputElement>('input')).every((field) => field.reportValidity())) { return; }
    setBusy(kind);
    setError(null);
    try {
      const focus = { mode: draft.mode, web_mode: draft.web_mode, time_window: draft.time_window };
      const focusUpdates = {
        ...(edits.mode !== undefined && { mode: draft.mode }),
        ...(edits.web_mode !== undefined && { web_mode: draft.web_mode }),
        ...(edits.time_window !== undefined && { time_window: draft.time_window }),
      };
      if (kind === 'default') {
        await saveSearchSettings(client, { focus: { ...focus, sources_only: draft.sourcesOnly,
          sources: draft.sources, excluded: draft.excluded } });
        void searchSettingsStore(client).getState().load();
        searchSettingsChanged();
      }
      if (!chatId) {
        let global = settings;
        if (kind === 'global') {
          global = fullSettings(await saveSearchSettings(client, { ...(settings.beta ? draft.web : settings),
            never: [...new Set([...settings.never, ...draft.web.never])] }));
          void searchSettingsStore(client).getState().load();
          searchSettingsChanged();
        }
        const keepHidden = !settings.beta && (kind === 'reset' || kind === 'global');
        const next = newChatRules(global, { ...rules, ...(kind === 'reset' ? defaultFocus : focus),
          web: keepHidden ? (rules.web ? { ...draft.web, never: [] } : null)
            : kind === 'global' || kind === 'reset' ? null : webTouched || rules.web ? draft.web : null,
          sources_only: kind === 'reset' ? false : draft.sourcesOnly,
          sources: kind === 'reset' ? [] : draft.sources, excluded: kind === 'reset' ? [] : draft.excluded });
        onSaved(next);
        if (kind === 'reset') { setEdits({}); }
        if (kind !== 'reset') {
          onClose();
        }
        return;
      }
      const next = kind === 'reset'
        ? await resetChatSearchRules(client, chatId)
        : await saveChatSearchRules(client, chatId, {
          ...focusUpdates,
          web: webTouched || rules.web || kind === 'global' ? draft.web : null, sources_only: draft.sourcesOnly, sources: draft.sources.map((s) => s.id),
          excluded: draft.excluded.map((s) => s.id), as_global: kind === 'global',
        });
      onSaved(next);
      if (kind === 'reset') { setEdits({}); }
      if (kind === 'global') {
        void searchSettingsStore(client).getState().load();
        searchSettingsChanged();
      }
      if (kind !== 'reset') {
        onClose();
      }
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div ref={panel} className="fp" aria-label="Search and sources for this chat" tabIndex={-1}>
      <div className="fp-head" data-changed={changed}><div><b>Focus</b><small>What this chat answers from</small></div>
        <button className="btn ghost sm" disabled={!!busy} onClick={() => void run('reset')}>Reset</button>
      </div>
      <div className="fp-modes" role="radiogroup" aria-label="Answer from">
        {modeOrder.map((mode) => <button key={mode} className="fp-mode" role="radio" aria-checked={mode === draft.mode}
          onClick={() => {
            const sources = draft.sources.filter(source => compatible(mode, source));
            set({ mode, sources, sourcesOnly: draft.sourcesOnly && sources.length > 0 });
          }}>
          {totals[mode] ? <span className="fp-dots" aria-hidden="true">
            {Array.from({ length: Math.min(32, totals[mode] ?? 0) }, (_, i) =>
              <i key={i} data-k={mode === 'wiki' || (mode === 'library' && i >= (totals.materials ?? 0)) ? 'w' : 'm'} />)}
          </span> : <span className="fp-dots fp-dots--none"><i /></span>}
          <span className="fp-mode__l"><PaperIcon name={{ library: 'library', materials: 'file-text', wiki: 'book-open', agent: 'sparkles' }[mode]} />{modes[mode]}</span>
          <small>{detail(mode, totals[mode])}</small>
        </button>)}
      </div>
      {draft.mode === 'agent' ? <p className="fp-agent"><PaperIcon name="shield" />
        Nothing from your library is sent in this chat. Answers come from the agent and the web, without citations to your materials.
      </p> : <section className="fp-sec" aria-label="Library">
        <div className="fp-h">Only these<small>{draft.sourcesOnly && draft.sources.length ?
          'Answers cite only ' + draft.sources.length + (draft.sources.length === 1 ? ' place' : ' places') + ' below' :
          'Empty — everything in the ' + draft.mode}</small></div>
        {!!draft.sources.length && <div className="fp-chips">
          {draft.sources.map((s) => <span className="fp-chip" key={s.id}>
            <PaperIcon name={s.kind === 'page' ? 'book-open' : s.kind === 'folder' ? 'folder' : 'file-text'} />
            {s.title || s.id}<button aria-label={'Remove ' + (s.title ?? s.id)}
              onClick={() => set({ sourcesOnly: draft.sources.length > 1, sources: draft.sources.filter(x => x.id !== s.id) })}><PaperIcon name="x" /></button>
          </span>)}
          <button className="btn sm ghost" onClick={() => set({ sourcesOnly: !draft.sourcesOnly })}>
            {draft.sourcesOnly ? 'All sources' : 'Only these'}</button>
        </div>}
        <SourcePicker mode={draft.mode} taken={[...draft.sources, ...draft.excluded].map((s) => s.id)}
          onPick={(s) => set({ sourcesOnly: true, sources: [...draft.sources, s] })} />
          {draft.excluded.length > 0 && (
            <>
              <ul className="kb-srcs" aria-label="Excluded from this chat">
                {draft.excluded.map((s) => (
                  <li key={s.id} className="kb-src is-out">
                    <span className="kb-src__name" title={s.title ?? s.id}>{s.title ?? 'No longer in the library'}</span>
                    <button type="button" className="kb-site__remove" aria-label={`Bring back ${s.title ?? s.id}`}
                      onClick={() => set({ excluded: draft.excluded.filter((x) => x.id !== s.id) })}><Icon name="close" size={11} /></button>
                  </li>
                ))}
              </ul>
              <p className="kb-spanel__note">Excluded from this chat: from now on the agent doesn’t get them. What it already read earlier in this chat may stay in the conversation.</p>
            </>
          )}
        </section>}
      <section className="fp-sec fp-web">
        <div className="fp-h">Web search<small>{draft.web_mode === 'off' ? 'Never in this chat' :
          draft.web_mode === 'allow' ? 'Allowed without asking' : 'You decide each time'}</small></div>
        <div className="fp-row">
          <div className="seg" role="radiogroup" aria-label="Web search">
            {([['ask', 'Ask each time'], ['allow', 'Allow'], ['off', 'Off']] as const).map(([v, label]) =>
              <button key={v} role="radio" aria-checked={draft.web_mode === v} onClick={() => set({ web_mode: v })}>{label}</button>)}
          </div>
          {draft.web_mode !== 'off' && <div className="seg" role="radiogroup" aria-label="Time window">
            {([['any', 'Any time'], ['5y', 'Last 5 years'], ['1y', 'Last year']] as const).map(([v, label]) =>
              <button key={v} role="radio" aria-checked={draft.time_window === v} onClick={() => set({ time_window: v })}>{label}</button>)}
          </div>}
        </div>
        {draft.web_mode !== 'off' && <div className="fp-never"><PaperIcon name="circle-x" /><span>Never</span>
          <SiteList label="Never search" sites={draft.web.never} inherited={settings.never} onChange={(never) => setWeb({ never })} />
        </div>}
        <details><summary>Web search lists</summary>
        {settings.beta ? (
          <section className="kb-spanel__group" aria-label="Web · only these sites">
            <h4 className="kb-spanel__title">Web · only these sites
              <Switch label="Web · only these sites" checked={draft.web.only_on} onChange={(on) => setWeb({ only_on: on })} />
            </h4>
            <SiteList label="Only these sites" sites={draft.web.only} dim={!draft.web.only_on} onChange={(only) => setWeb({ only })} />
            <OnlySitesNote rules={draft.web} />
          </section>
        ) : (
          <section className="kb-spanel__group" aria-label="Web search lists">
            <h4 className="kb-spanel__title">Web search lists</h4>
            <p className="kb-spanel__note">Turning on Beta search features immediately restores saved “Only these sites” and “Preferred sites” rules across all chats. Blocked sites stay blocked.</p>
            <Button size="sm" disabled={!!busy} busy={busy === 'enable'} onClick={() => void enableLists()}>Enable site lists for all chats</Button>
          </section>
        )}
        {settings.beta && (
          <section className="kb-spanel__group" aria-label="Prefer">
            <h4 className="kb-spanel__title">Prefer</h4>
            <SiteList label="Prefer" sites={draft.web.prefer} onChange={(prefer) => setWeb({ prefer })} />
          </section>
        )}
        <p className="kb-spanel__note">Sites from Settings are dashed; a chat can add to them but not remove the blocked ones.</p>
          <button className="btn ghost sm" disabled={!!busy} onClick={() => void run('global')}>Save as global</button>
        </details>
      </section>
      {error && <p role="alert">{error}</p>}
      <div className="fp-foot"><span>Starts from Settings → Search</span><span className="sp" />
        <button className="btn ghost sm" disabled={!!busy} onClick={() => void run('default')}>Use for new chats</button>
        <button className="btn fill sm" disabled={!!busy} onClick={() => void run('save')}>Done</button>
      </div>
    </div>
  );
}
/** Search the whole library for folders alongside material and wiki mentions. */
function SourcePicker({ mode, taken, onPick }: { mode: Mode; taken: ReadonlyArray<string>; onPick: (source: KbSourceRef) => void }) {
  const { client } = useServices();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Array<KbSourceRef>>([]);
  const [active, setActive] = useState(0);
  const listId = useId();
  const input = useRef<HTMLInputElement | null>(null);
  const close = () => { setOpen(false); setFound([]); setQ(''); };
  const pick = (source: KbSourceRef) => { onPick(source); close(); };
  useEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, found, listId]);
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      const query = { q: q.trim(), limit: 8 };
      Promise.all([
        client.call('GET /kb/mentions', { query }),
        mode === 'wiki' ? [] : client.call('GET /kb/folders', { query }),
      ]).then(([res, folders]) => {
        if (!live) {
          return;
        }
        const materials = res.materials.map((m: KbRef) => ({ id: m.id, kind: 'material' as const, title: m.title }));
        const pages = res.pages.map((p: KbPageRef) => ({ id: p.id, kind: 'page' as const, title: p.title }));
        setActive(0);
        const groups = folders.map((folder) => ({ id: folder.id, kind: 'folder' as const, title: folder.name }));
        setFound([...materials, ...pages, ...groups].filter((s) => !taken.includes(s.id) && compatible(mode, s)));
      }, () => { if (live) { setFound([]); } });
    }, 120);
    return () => { live = false; window.clearTimeout(timer); };
  }, [client, open, q, taken, mode]);

  return (
    <div>
      <label className="fp-add"><PaperIcon name="plus" />
      <input ref={input} aria-label="Add to focus" placeholder="Add a folder, material or page"
        role="combobox" aria-expanded={found.length > 0} aria-controls={listId}
        aria-activedescendant={found[active] ? `${listId}-${active}` : undefined}
        value={q} onChange={(e) => { setOpen(!!e.target.value); setFound([]); setQ(e.target.value); }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
          if (!found.length) {
            return;
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length);
          }
          if (e.key === 'Enter' && found[active]) { e.preventDefault(); pick(found[active]); }
        }} /></label>
      {found.length > 0 && (
        <ul className="fp-res" role="listbox" id={listId} aria-label="Materials and pages">
          {found.map((source, i) => (
            <li key={source.id} role="presentation">
              <button type="button" className="mi" role="option" id={`${listId}-${i}`} aria-selected={active === i}
                onMouseDown={(event) => event.preventDefault()} onClick={() => pick(source)}>
                <Icon name={source.kind === 'page' ? 'wiki' : source.kind === 'folder' ? 'folder' : 'text'} size={12} />{source.title}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

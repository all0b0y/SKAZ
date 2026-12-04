import { useEffect, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef, KeyboardEvent, ReactElement } from 'react';
import type { KbAgent, KbAgentModel } from '../../api/kb/types.gen';
import type { EngineId } from '../api/names';
import { Icon, Segmented } from '../ui';
import { searchableOptions, SelectMenu, SelectTrigger } from '../ui/Select';
import { Popover } from '../ui/Popover';
import { EngineBadge } from '../ui/EngineBadge';
import { ProviderIcon } from '../ui/ProviderIcon';
import { agentShown, favoritesOf, matchesModel, modelName, ownProvider, sectionsOf } from './modelCatalog';
import { answeringModel, ENGINE_ORDER, ENGINE_NAME } from '../state/agents';
import { disabledModelProvider, providerEnabled } from '../state/modelAvailability';
import type { AgentChoice } from '../state/chats';
import { useAgents, useServices, useUi } from '../state/context';

const STATE_LABEL: Partial<Record<KbAgent['state'], string>> = {
  not_installed: 'not installed',
  signed_out: 'not signed in',
  outdated: 'needs an update',
  unavailable: 'unavailable',
  preparing: 'preparing',
};

const EFFORT_LABEL: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high' };
export const effortLabel = (e: string) => EFFORT_LABEL[e] ?? e.charAt(0).toUpperCase() + e.slice(1);

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  // In the search field only ↓ leaves it for the list; the other keys edit the text.
  if (event.target instanceof HTMLInputElement && event.key !== 'ArrowDown') { return; }
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])'));
  if (!items.length) { return; }
  const candidates: ReadonlyArray<Element | null> = items;
  const i = candidates.indexOf(document.activeElement);
  let next: HTMLElement | undefined;
  if (event.key === 'ArrowDown') { next = items[(i + 1) % items.length]; }
  else if (event.key === 'ArrowUp') { next = items[(i - 1 + items.length) % items.length]; }
  else if (event.key === 'Home') { next = items[0]; }
  else if (event.key === 'End') { next = items.at(-1); }
  if (next) { event.preventDefault(); next.focus(); }
}

/** Provider sections the user folded in this window (decision Q15: a provider heading collapses). */
const folded = new Set<string>();

function ModelItem({ agent, model, checked, ready, label, onPick, onStar }: {
  agent: KbAgent;
  model: KbAgentModel;
  checked: boolean;
  ready: boolean;
  /** "hidden" when search or "+ N hidden" shows a model the picker normally leaves out. */
  label?: string;
  onPick: () => void;
  onStar: () => void;
}) {
  const star = model.favorite ? 'Remove from favorites' : 'Add to favorites';
  return (
    <div className="kb-agentmenu__row" data-model={model.id}>
      <button type="button" role="menuitemradio" tabIndex={-1} className="kb-menu__item kb-agentmenu__item"
        aria-checked={checked} aria-disabled={!ready || undefined} aria-label={`${modelName(model)}${label ? `, ${label}` : ''}`}
        title={`${model.id}${label ? ` · ${label}` : ''} · ⇧Click: ${star.toLowerCase()}`}
        onClick={(e) => {
          if (e.shiftKey) { e.preventDefault(); onStar(); return; }
          if (ready) { onPick(); }
        }}>
        <span className="kb-menu__label">{model.name || model.label}</span>
        {model.tag && <span className="kb-agentmenu__tag">{model.tag}</span>}
        {label && <span className="kb-agentmenu__hidden">{label}</span>}
        {checked && <Icon name="check" size={14} />}
      </button>
      <button type="button" tabIndex={-1} className={`kb-agentmenu__star${model.favorite ? ' is-on' : ''}`} aria-label={`${star}: ${modelName(model)} (${agent.name})`}
        aria-pressed={model.favorite} onClick={onStar}>
        <Icon name="star" size={13} />
      </button>
    </div>
  );
}

/**
 * Agent + model in the message field (v21, decision 34; 0.3.1 K4 variant A, like Hermes desktop):
 * a search on top that also finds hidden models, Favorites (★ or ⇧Click, in the order they were
 * added), then the agents shown in the picker, each with its provider sections and the models shown
 * there, "+ N hidden" to see the rest. Only connected agents can be chosen — the others say why. On
 * an existing chat the new agent gets the conversation as context. Nothing is swapped silently.
 */
/** A choice above the agents in the menu (Settings: "Same as wiki model", "Off", "Default agent…"). */
export interface PickerTopItem {
  id: string;
  label: string;
  checked: boolean;
  onPick: () => void;
}

/** The last model and reasoning chosen for an agent, shown as "last: …" and restored on a switch. */
export type LastOf = (engine: EngineId) => { model: string | null; effort: string | null } | null | undefined;

/** The same menu in Settings (models screen v2): its own name and button text, extra items, reasoning. */
export interface PickerSettingsUse {
  menuLabel: string;
  buttonLabel: string;
  buttonText: string;
  buttonEngine: EngineId | null;
  topItems?: Array<PickerTopItem>;
  /** Reasoning of the chosen model, as buttons at the bottom of the menu. */
  reasoning?: { efforts: Array<string>; value: string | null; onChange: (effort: string) => void };
  testId: string;
  /** A selected Settings tile anchors its own agent’s menu. */
  tile?: {
    engine: EngineId;
    active: boolean;
    button: ReactElement<ComponentPropsWithoutRef<'button'>>;
  };
}

const lastOfAgent = (agents: { agents: Array<KbAgent> } | null): LastOf => (engine) => agents?.agents.find((a) => a.id === engine)?.last_choice;

export function AgentPicker({ choice, onChoose, existingChat, lastOf, settings, openRequest = 0 }: {
  choice: AgentChoice | null;
  onChoose: (choice: AgentChoice) => void;
  existingChat: boolean;
  /** Default: each agent's last chat choice (models screen v2). */
  lastOf?: LastOf;
  settings?: PickerSettingsUse;
  /** Incrementing counter to open the picker externally without submitting. */
  openRequest?: number;
}) {
  const anchor = useRef<HTMLButtonElement | null>(null);
  const search = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const [recent, setRecent] = useState<Array<{ engine: EngineId; model: string | null }>>([]);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [, setFoldTick] = useState(0);
  const agents = useAgents((s) => s.agents);
  const { agents: agentsStore } = useServices();
  useEffect(() => {
    if (openRequest > 0) { setOpen(true); }
  }, [openRequest]);
  // Opening the menu checks the agents by themselves (throttled in the store).
  useEffect(() => { if (open) { agentsStore.getState().autoCheck('open'); } }, [open, agentsStore]);
  useEffect(() => { if (!open) { setQuery(''); setExpanded(new Set()); } }, [open]);
  const openSettings = useUi((s) => s.openSettings);
  const openEditModels = useUi((s) => s.openEditModels);
  const current = choice ? agents?.agents.find((a) => a.id === choice.engine) : undefined;
  const currentModel = choice?.model ? current?.models.find((m) => m.id === choice.model) : undefined;
  const providerDisabled = !!disabledModelProvider(current, choice?.model);
  const disabledLabel = providerDisabled ? 'Provider disabled' : null;
  // Bug 5: "as set in the agent" names the model that answers — «Codex · GPT-…», not just «Codex».
  const defaultModel = !choice?.model && current?.id !== 'hermes' ? answeringModel(current, null) : undefined;
  const modelLabel = choice?.model
    ? (currentModel ? modelName(currentModel) : choice.model)
    : current?.id === 'hermes' ? 'As set in Hermes'
      : choice ? (defaultModel ? `${ENGINE_NAME[choice.engine]} · ${modelName(defaultModel)}` : ENGINE_NAME[choice.engine]) : 'No agent';

  const last = lastOf ?? lastOfAgent(agents);
  const pick = (engine: EngineId, model: string | null) => {
    const agent = agentsStore.getState().agents?.agents.find((a) => a.id === engine);
    if (agent?.state !== 'ready') { return; }
    const m = agent.models.find((x) => x.id === model);
    if (model && (!m || !providerEnabled(agent, m.provider))) { return; }
    const remembered = last(engine);
    // The same agent keeps its reasoning; another one gets back what was chosen for that model last.
    const effort = engine === choice?.engine && m?.efforts.includes(choice.effort ?? '') ? choice.effort
      : remembered && remembered.model === model && m?.efforts.includes(remembered.effort ?? '') ? remembered.effort
        : m?.default_effort ?? null;
    setOpen(false);
    anchor.current?.focus({ preventScroll: true });
    if (settings) { setRecent(old => [{ engine, model }, ...old.filter(x => x.engine !== engine || x.model !== model)].slice(0, 3)); }
    onChoose({ engine, model, effort });
  };
  const star = (engine: EngineId, model: KbAgentModel) => {
    void agentsStore.getState().changeModels([{ kind: 'favorite', engine, model: model.id, value: !model.favorite }]);
  };
  const isChecked = (engine: EngineId, model: string) => choice?.engine === engine && choice.model === model;
  const item = (agent: KbAgent, m: KbAgentModel, label?: string) => (
    <ModelItem key={`${agent.id}:${m.id}`} agent={agent} model={m} checked={isChecked(agent.id, m.id)} ready={agent.state === 'ready'}
      label={label} onPick={() => pick(agent.id, m.id)} onStar={() => star(agent.id, m)} />
  );

  const tile = settings?.tile;
  const catalog = ENGINE_ORDER.map(id => agents?.agents.find(a => a.id === id)).filter((a): a is KbAgent => !!a);
  const available = settings ? catalog.filter(a => a.state === 'ready' && (!tile || a.id === tile.engine)) : catalog;
  const optionCount = (settings?.topItems?.length ?? 0) + available.reduce((n, a) =>
    n + (a.models.length ? a.models.filter(m => providerEnabled(a, m.provider)).length : 1), 0);
  const searchable = !settings || searchableOptions(optionCount);
  const searching = searchable && query.trim().length > 0;
  const favorites = agents && !tile ? favoritesOf(agents).filter(({ agent }) => !settings || agent.state === 'ready') : [];

  const lastLabel = (agent: KbAgent): string | null => {
    if (agent.id === choice?.engine) { return null; }
    const remembered = last(agent.id);
    if (!remembered?.model) { return null; }
    const m = agent.models.find((x) => x.id === remembered.model);
    if (m && !providerEnabled(agent, m.provider)) { return null; }
    return m ? modelName(m) : remembered.model;
  };
  const agentGroup = (agent: KbAgent) => {
    const ready = agent.state === 'ready';
    const note = STATE_LABEL[agent.state];
    const head = !tile && (
      <div className="kb-agentmenu__head">
        <EngineBadge engine={agent.id} />
        <b>{agent.name}</b>
        {!agent.visible && <span className="kb-agentmenu__hidden">hidden</span>}
        {note && <span className="kb-agentmenu__state">{note}</span>}
        {lastLabel(agent) && <span className="kb-agentmenu__last">last: {lastLabel(agent)}</span>}
      </div>
    );
    if (agent.models.length === 0) {
      if (searching && !matchesModel(query, agent, {
        id: '', label: '', name: `As set in ${agent.name}`, tag: null, provider: '', provider_label: '',
        efforts: [], default_effort: null, visible: false, selected: false, default_visible: false, favorite: false,
      })) { return null; }
      return (
        <div key={agent.id} className="kb-agentmenu__group" role="group" aria-label={agent.name}>
          {head}
          <button type="button" role="menuitemradio" tabIndex={-1} className="kb-menu__item kb-agentmenu__item"
            aria-checked={choice?.engine === agent.id} aria-disabled={!ready || undefined}
            onClick={() => { if (ready) { pick(agent.id, null); } }}>
            <span className="kb-menu__label">As set in {agent.name.replace(' Agent', '')}</span>
            {choice?.engine === agent.id && <Icon name="check" size={14} />}
          </button>
        </div>
      );
    }
    if (tile) {
      const models = agent.models.filter(m => providerEnabled(agent, m.provider) && (!searching || matchesModel(query, agent, m)));
      if (!models.length) { return null; }
      return <div key={agent.id} className="kb-menu__list" role="group" aria-label={agent.name}>
        {models.map(m => <button key={m.id} type="button" role="menuitemradio" tabIndex={-1} className="kb-menu__item"
          aria-checked={isChecked(agent.id, m.id)} onClick={() => pick(agent.id, m.id)}>
          <span className="kb-menu__label">{modelName(m)}</span>{isChecked(agent.id, m.id) && <Icon name="check" size={14} />}
        </button>)}
      </div>;
    }
    const sections = sectionsOf(agent).map((section) => {
      if (!section.provider.visible) { return null; }
      const all = section.models;
      if (searching) {
        const found = all.filter((m) => matchesModel(query, agent, m));
        return { section, shown: found, hidden: [] as Array<KbAgentModel> };
      }
      const shown = all.filter((m) => m.visible || isChecked(agent.id, m.id));
      return { section, shown, hidden: all.filter((m) => !shown.includes(m)) };
    }).filter((s): s is NonNullable<typeof s> => s !== null && (s.shown.length > 0 || (!searching && s.hidden.length > 0)));
    if (sections.length === 0) { return null; }
    const plain = ownProvider(agent);
    return (
      <div key={agent.id} className="kb-agentmenu__group" role="group" aria-label={agent.name}>
        {head}
        {sections.map(({ section, shown, hidden }) => {
          const key = `${agent.id}::${section.provider.id}`;
          const isFolded = !searching && folded.has(key);
          const more = expanded.has(key);
          return (
            <div key={key} className="kb-agentmenu__section" data-provider={section.provider.id}>
              {!plain && (
                <button type="button" tabIndex={-1} role="menuitem" className="kb-menu__item kb-agentmenu__provider" aria-expanded={!isFolded}
                  onClick={() => { if (isFolded) { folded.delete(key); } else { folded.add(key); } setFoldTick((n) => n + 1); }}>
                  <ProviderIcon provider={section.provider.id} name={section.provider.label} size={14} />
                  <span className="kb-menu__label">{section.provider.label}</span>
                  <Icon name={isFolded ? 'chevronRight' : 'chevronDown'} size={12} />
                </button>
              )}
              {!isFolded && shown.map((m) => item(agent, m, m.visible ? undefined : 'hidden'))}
              {!isFolded && more && hidden.map((m) => item(agent, m, 'hidden'))}
              {!isFolded && !searching && hidden.length > 0 && (
                <button type="button" tabIndex={-1} role="menuitem" className="kb-menu__item kb-agentmenu__more"
                  onClick={() => setExpanded((s) => { const n = new Set(s); if (n.has(key)) { n.delete(key); } else { n.add(key); } return n; })}>
                  <span className="kb-menu__label">{more ? 'Show fewer' : `+ ${hidden.length} hidden`}</span>
                </button>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const shownAgents = available.filter(a => agents && (tile || searching || agentShown(agents, a.id) || a.id === choice?.engine));
  const recentRows = settings && !searching && searchable ? recent.flatMap(r => {
    const agent = shownAgents.find(a => a.id === r.engine && a.state === 'ready');
    const model = agent?.models.find(m => m.id === r.model && providerEnabled(agent, m.provider));
    if (!agent || (r.model && !model)) { return []; }
    const label = agent.name + ' · ' + (model ? modelName(model) : 'Agent’s own setting');
    return [<button type="button" role="menuitemradio" key={label} tabIndex={-1} className="kb-menu__item"
      aria-label={label} aria-checked={choice?.engine === agent.id && choice.model === r.model} onClick={() => pick(agent.id, r.model)}>
      <EngineBadge engine={agent.id} size={16} /><span className="kb-menu__label">{model ? modelName(model) : 'Agent’s own setting'}</span>
      <span className="kb-menu__note">{agent.name}</span>{choice?.engine === agent.id && choice.model === r.model && <Icon name="check" size={14} />}
    </button>];
  }) : [];
  const groups = shownAgents.map(agentGroup).filter(Boolean);
  const favoriteRows = searching ? [] : favorites;
  const Menu = settings ? SelectMenu : Popover;

  return (
    <>
      {tile ? (
        <button {...tile.button.props} ref={anchor} type="button" aria-expanded={tile.active ? open : undefined}
          onClick={event => {
            if (tile.active) { setKeyboard(event.detail === 0); setOpen(v => !v); }
            else { tile.button.props.onClick?.(event); }
          }} />
      ) : settings ? (
        <SelectTrigger ref={anchor} aria-haspopup="menu" aria-expanded={open}
          aria-label={[settings.buttonLabel, disabledLabel].filter(Boolean).join(', ')} onClick={e => { setKeyboard(e.detail === 0); setOpen(v => !v); }} data-testid={settings.testId}>
          {settings.buttonEngine && <EngineBadge engine={settings.buttonEngine} size={16} />}
          <span className="kb-picker__label">{settings.buttonText}{disabledLabel && ` · ${disabledLabel}`}</span>
        </SelectTrigger>
      ) : (
        <button ref={anchor} type="button" className="kb-picker" aria-haspopup="menu" aria-expanded={open}
          aria-label={`Agent and model: ${[choice ? ENGINE_NAME[choice.engine] : 'none', modelLabel, disabledLabel].filter((v, i, all) => v && all.indexOf(v) === i).join(', ')}`}
          onClick={() => setOpen((v) => !v)} data-testid="agent-picker">
          {choice && <EngineBadge engine={choice.engine} size={16} />}
          <span className="kb-picker__label">{disabledLabel ? `${modelLabel} · ${disabledLabel}` : choice?.model && current ? current.name.replace(/ Agent$/, '') : modelLabel}</span>
          <Icon name="chevronDown" size={12} />
        </button>
      )}
      <Menu keyboard={keyboard} open={open} onClose={() => setOpen(false)} anchorRef={anchor} placement={settings ? 'bottom-end' : 'top-end'}
        label={settings?.menuLabel ?? 'Agent and model'} role="menu" className="kb-menu kb-agentmenu" onKeyDown={settings ? e => { setKeyboard(true); moveFocus(e); } : moveFocus}
        width={tile ? 200 : settings ? 320 : 340}>
        {searchable && <div className={settings ? 'kb-choice-menu__search' : 'kb-agentmenu__search'}>
          <Icon name="search" size={13} />
          <input ref={search} type="search" aria-label="Search models" placeholder="Search models, hidden ones too" value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (!settings && e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); }
              if (settings && e.key === 'Enter' && query) {
                const first = e.currentTarget.closest('[role="menu"]')?.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not([aria-disabled="true"])');
                if (first) { e.preventDefault(); first.click(); }
              }
            }} />
        </div>}
        {!agents && <p className="kb-agentmenu__note">Agents couldn’t be read. Try again in a moment.</p>}
        {recentRows.length > 0 && <div className="kb-agentmenu__group" role="group" aria-label="Recent">
          <div className="kb-choice-menu__group">Recent</div>{recentRows}
        </div>}
        {settings?.topItems && !searching && (
          <div className="kb-agentmenu__group kb-agentmenu__top" role="group" aria-label="Options">
            {settings.topItems.map((t) => (
              <button key={t.id} type="button" role="menuitemradio" tabIndex={-1} className="kb-menu__item kb-agentmenu__item" aria-checked={t.checked}
                onClick={() => { setOpen(false); anchor.current?.focus({ preventScroll: true }); t.onPick(); }}>
                <span className="kb-menu__label">{t.label}</span>
                {t.checked && <Icon name="check" size={14} />}
              </button>
            ))}
          </div>
        )}
        {favoriteRows.length > 0 && (
          <div className="kb-agentmenu__group kb-agentmenu__favorites" role="group" aria-label="Favorites">
            <div className="kb-agentmenu__head"><Icon name="star" size={14} /><b>Favorites</b></div>
            {favoriteRows.map(({ agent, model }) => (
              <div key={`fav-${agent.id}:${model.id}`} className="kb-agentmenu__favrow">
                <EngineBadge engine={agent.id} size={16} />
                {item(agent, model)}
              </div>
            ))}
          </div>
        )}
        {groups}
        {agents && searching && groups.length === 0 && <p className="kb-agentmenu__note">No model matches “{query.trim()}”.</p>}
        {settings?.reasoning && settings.reasoning.efforts.length > 0 && (
          <div className="kb-agentmenu__reasoning">
            <span aria-hidden="true">Reasoning</span>
            <Segmented<string> label="Reasoning" size="sm" value={settings.reasoning.value ?? ''}
              onChange={(e) => settings.reasoning?.onChange(e)}
              options={settings.reasoning.efforts.map((e) => ({ value: e, label: effortLabel(e) }))} />
          </div>
        )}
        <div className="kb-agentmenu__foot">
          {existingChat && <p className="kb-agentmenu__note">A new agent gets this whole chat as context.</p>}
          <button type="button" role="menuitem" tabIndex={-1} className="kb-menu__item"
            onClick={() => { setOpen(false); openEditModels({ engine: choice?.engine, readyOnly: !!settings }); }}>
            <Icon name="editModels" size={14} /><span className="kb-menu__label">Edit models…</span>
          </button>
          {!settings && (
            <button type="button" role="menuitem" tabIndex={-1} className="kb-menu__item"
              onClick={() => { setOpen(false); openSettings('models'); }}>
              <Icon name="settings" size={14} /><span className="kb-menu__label">Manage models…</span>
            </button>
          )}
        </div>
      </Menu>
    </>
  );
}

/** Reasoning effort of the chosen model; absent when the model has none (Hermes). */
export function EffortPicker({ efforts, value, onChange }: { efforts: Array<string>; value: string | null; onChange: (e: string) => void }) {
  const anchor = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [first] = efforts;
  if (first === undefined) { return null; }
  const shown = value && efforts.includes(value) ? value : first;
  return (
    <>
      <button ref={anchor} type="button" className="kb-picker kb-effort" aria-haspopup="menu" aria-expanded={open}
        aria-label={`Effort: ${effortLabel(shown)}`} onClick={() => setOpen((v) => !v)}>
        <span className="kb-picker__label">{effortLabel(shown)}</span>
        <Icon name="chevronDown" size={12} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchor} placement="top-end" label="Effort" role="menu"
        className="kb-menu" onKeyDown={moveFocus} width={180}>
        {efforts.map((e) => (
          <button key={e} type="button" role="menuitemradio" tabIndex={-1} aria-checked={e === shown} className="kb-menu__item"
            onClick={() => { setOpen(false); anchor.current?.focus({ preventScroll: true }); onChange(e); }}>
            <span className="kb-menu__label">{effortLabel(e)}</span>
            {e === shown && <Icon name="check" size={14} />}
          </button>
        ))}
      </Popover>
    </>
  );
}

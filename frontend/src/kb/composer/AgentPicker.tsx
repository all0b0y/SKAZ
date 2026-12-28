import { Fragment } from 'react';
import { PaperIcon } from '../paper/Icon';
import { isDom } from '../../lib/isDom';
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { KbAgent, KbAgentModel } from '../../api/kb/types.gen';
import type { EngineId } from '../api/names';
import { Icon, Segmented } from '../ui';
import { Popover } from '../ui/Popover';
import { EngineBadge } from '../ui/EngineBadge';
import { ProviderIcon } from '../ui/ProviderIcon';
import { agentShown, favoritesOf, matchesModel, modelName, ownProvider, sectionsOf } from './modelCatalog';
import { answeringModel, ENGINE_ORDER, ENGINE_NAME } from '../state/agents';
import { disabledModelProvider, providerEnabled } from '../state/modelAvailability';
import type { AgentChoice } from '../state/chats';
import { updateOf } from '../state/agentUpdates';
import { useAgentUpdates, useAgents, useServices, useUi } from '../state/context';

const STATE_LABEL: Partial<Record<KbAgent['state'], string>> = {
  not_installed: 'not installed',
  signed_out: 'not signed in',
  outdated: 'needs an update',
  unavailable: 'unavailable',
  preparing: 'preparing',
};

const EFFORT_LABEL = new Map([['minimal', 'Minimal'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high']]);
export const effortLabel = (e: string) => EFFORT_LABEL.get(e) ?? e.charAt(0).toUpperCase() + e.slice(1);

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented) { return; }
  // In the search field only ↓ leaves it for the list; the other keys edit the text.
  if (isDom(event.target, HTMLInputElement) && event.key !== 'ArrowDown') { return; }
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
  const [open, setOpen] = useState(openRequest > 0);
  const [requestSeen, setRequestSeen] = useState(openRequest);
  const [query, setQuery] = useState('');
  const [searchVisible, setSearchVisible] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [, setFoldTick] = useState(0);
  const agents = useAgents((s) => s.agents);
  const { agents: agentsStore, agentUpdates } = useServices();
  const updates = useAgentUpdates((s) => s.view);
  const pending = useAgentUpdates((s) => s.pending);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selected, setSelected] = useState<EngineId | null>(null);
  const column = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && !settings) { void agentUpdates.getState().load(); }
  }, [agentUpdates, open, settings]);
  if (requestSeen !== openRequest) {
    setRequestSeen(openRequest);
    if (openRequest > 0) { setOpen(true); }
  }
  // Opening the menu checks the agents by themselves (throttled in the store).
  useEffect(() => { if (open) { agentsStore.getState().autoCheck('open'); } }, [open, agentsStore]);
  const closePicker = () => { setOpen(false); setQuery(''); setExpanded(new Set()); setSelected(null); setActionError(null); };
  const togglePicker = () => { if (open) { closePicker(); } else { setOpen(true); } };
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
  const pick = (engine: EngineId, model: string | null, keepOpen = false) => {
    const agent = agentsStore.getState().agents?.agents.find((a) => a.id === engine);
    if (agent?.state !== 'ready') { return; }
    const m = agent.models.find((x) => x.id === model);
    if (model && (!m || !providerEnabled(agent, m.provider))) { return; }
    const remembered = last(engine);
    // The same agent keeps its reasoning; another one gets back what was chosen for that model last.
    const effort = engine === choice?.engine && m?.efforts.includes(choice.effort ?? '') ? choice.effort
      : remembered && remembered.model === model && m?.efforts.includes(remembered.effort ?? '') ? remembered.effort
        : m?.default_effort ?? null;
    if (!keepOpen) {
      closePicker();
      anchor.current?.focus({ preventScroll: true });
    }
    onChoose({ engine, model, effort });
  };
  const star = (engine: EngineId, model: KbAgentModel) => {
    setActionError(null);
    void agentsStore.getState().changeModels([{ kind: 'favorite', engine, model: model.id, value: !model.favorite }])
      .then((result) => { if (!result.ok) { setActionError(result.error); } });
  };
  const isChecked = (engine: EngineId, model: string) => choice?.engine === engine && choice.model === model;
  const item = (agent: KbAgent, m: KbAgentModel, label?: string, favorite = false) => (
    <ModelItem key={`${agent.id}:${m.id}`} agent={agent} model={m} checked={isChecked(agent.id, m.id)} ready={agent.state === 'ready'}
      label={label} onPick={() => pick(agent.id, m.id, !settings && !favorite)} onStar={() => star(agent.id, m)} />
  );

  const searching = query.trim().length > 0;
  const favorites = agents ? favoritesOf(agents) : [];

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
    const head = (
      <div className="kb-agentmenu__head">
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

  const shownAgents = agents ? ENGINE_ORDER.map((engine) => agents.agents.find((a) => a.id === engine))
    .filter((a): a is KbAgent => !!a && (searching || agentShown(agents, a.id) || a.id === choice?.engine)) : [];
  const groups = shownAgents.filter((a) => !selected || searching || a.id === selected).map(agentGroup).filter(Boolean);
  const markSeen = !!updates?.unseen && updates.agents.every((offer) => !offer.unseen
    || shownAgents.some((agent) => agent.id === offer.engine));
  useEffect(() => {
    if (open && !settings && markSeen) { void agentUpdates.getState().markSeen(); }
  }, [agentUpdates, open, markSeen, settings]);
  const chooseAgent = (agent: KbAgent) => {
    if (agent.state !== 'ready') { closePicker(); openSettings('conn'); return; }
    setQuery('');
    setSelected(agent.id);
    if (agent.id === choice?.engine) { return; }
    const remembered = last(agent.id)?.model;
    const model = agent.models.find((m) => m.id === remembered && providerEnabled(agent, m.provider))
      ?? agent.models.find((m) => m.id === agent.current_model && providerEnabled(agent, m.provider))
      ?? agent.models.find((m) => m.visible && providerEnabled(agent, m.provider));
    if (!model && agent.models.length) { closePicker(); openEditModels({ engine: agent.id }); return; }
    pick(agent.id, model?.id ?? null, true);
  };
  const updateAgent = async (engine: EngineId) => {
    setActionError(null);
    const result = await agentUpdates.getState().update(engine);
    if (!result.ok) { setActionError(result.error); }
  };
  const answer = currentModel ?? defaultModel;
  const effort = choice?.effort ?? answer?.default_effort ?? answer?.efforts[0];
  useEffect(() => {
    if (open && !settings && !searching) {
      column.current?.querySelector('[aria-checked="true"]')?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [open, choice?.engine, selected, searching, settings]);
  const favoriteRows = searching ? [] : favorites;

  return (
    <>
      {settings ? (
        <button ref={anchor} type="button" className="kb-picker kb-picker--field" aria-haspopup="menu" aria-expanded={open}
          aria-label={[settings.buttonLabel, disabledLabel].filter(Boolean).join(', ')} onClick={togglePicker} data-testid={settings.testId}>
          {settings.buttonEngine && <EngineBadge engine={settings.buttonEngine} size={16} />}
          <span className="kb-picker__label">{settings.buttonText}{disabledLabel && ` · ${disabledLabel}`}</span>
          <Icon name="chevronDown" size={12} />
        </button>
      ) : (
        <button ref={anchor} type="button" className="pk-btn" aria-haspopup="menu" aria-expanded={open}
          aria-label={`Agent and model: ${[choice ? ENGINE_NAME[choice.engine] : 'none', modelLabel, disabledLabel].filter((v, i, all) => v && all.indexOf(v) === i).join(', ')}`}
          onClick={togglePicker} data-testid="agent-picker">
          {choice && <EngineBadge engine={choice.engine} size={16} />}
          <span className="pk-btn__m">{disabledLabel ? `${modelLabel} · ${disabledLabel}` : modelLabel}</span>
          {effort && <span className="pk-btn__e">{effortLabel(effort)}</span>}
          <PaperIcon name="chevron-down" />
        </button>
      )}
      {!settings && <Popover open={open} onClose={closePicker} anchorRef={anchor} placement="top-end"
        label="Agent and model" role="menu" className="pk" scope="window" glide={false} onKeyDown={moveFocus}>
        <div className="pk-favs" role={favoriteRows.length ? 'group' : undefined}
          aria-label={favoriteRows.length ? 'Favorites' : undefined}>
          <span className="pk-favs__l" aria-hidden="true">Favorites</span>
          {favoriteRows.map(({ agent, model }) => <button key={agent.id + model.id} className="pk-fav" aria-pressed={isChecked(agent.id, model.id)}
            onClick={() => pick(agent.id, model.id)} title={agent.name + ' · ' + modelName(model)}>
            <EngineBadge engine={agent.id} size={16} /><b>{modelName(model)}</b>
            <span>{model.default_effort ? effortLabel(model.default_effort) : ''}</span>
          </button>)}
          <span className="sp" />
          <button className="ib sm" aria-label="Search models" onClick={() => { setSearchVisible(!searchVisible); setQuery(''); }}><PaperIcon name="search" /></button>
          <button className="ib sm" aria-label="Edit models" onClick={() => { closePicker(); openEditModels(choice ? { engine: choice.engine } : undefined); }}>
            <PaperIcon name="settings" /></button>
        </div>
        {searchVisible && <input ref={search} autoFocus className="input" placeholder="Search models, hidden ones too" aria-label="Search models"
          value={query} onChange={(e) => setQuery(e.target.value)} />}
        <div className="pk-grid">
          <div className="pk-col pk-agents" role="group" aria-label="Agent">
            {shownAgents.map((agent) => {
              const offer = updateOf(updates, agent.id);
              const updating = offer && offer.phase !== 'idle';
              const off = agent.state !== 'ready';
              const note = updating ? (offer.phase === 'queued' ? 'Update queued' : 'Updating…') :
                offer?.available ? offer.latest + ' is ready' : off ? agent.reason || STATE_LABEL[agent.state] : null;
              return <div key={agent.id} className="pk-agent" data-off={note ? 'update' : undefined}>
                <button className="pk-row" aria-pressed={choice?.engine === agent.id} aria-label={agent.name} onClick={() => chooseAgent(agent)}>
                  <EngineBadge engine={agent.id} /><span className="t"><b>{agent.name}</b>{note && <small>{note}</small>}</span>
                </button>
                {!updating && offer?.available && <button className="pk-link" title={offer.note} disabled={!!pending[agent.id]}
                  aria-label={'Update ' + agent.name} onClick={() => void updateAgent(agent.id)}>Update</button>}
                {off && !offer?.available && !updating && <button className="pk-link" onClick={() => chooseAgent(agent)}>Settings</button>}
              </div>;
            })}
            {!agents && <p className="pk-note">Agents couldn’t be read. Try again in a moment.</p>}
          </div>
          <div ref={column} className="pk-col pk-models" role="group" aria-label="Model">
            {shownAgents.filter(a => searching || a.id === (selected ?? choice?.engine ?? shownAgents[0]?.id)).map(agent => {
              const sections = sectionsOf(agent);
              const hiddenProviders = sections.filter(s => !s.provider.visible).length;
              return <Fragment key={agent.id}>
                {!agent.models.length && <button className="pk-row pk-model" onClick={() => pick(agent.id, null, true)}>
                  <span className="t"><b>As set in {agent.name}</b></span></button>}
                {sections.filter(s => s.provider.visible).map(({ provider, models }) => {
                  const key = agent.id + ':' + provider.id;
                  const shown = models.filter(m => searching ? matchesModel(query, agent, m) :
                    expanded.has(key) || m.visible || isChecked(agent.id, m.id));
                  return <Fragment key={key}>
                    {shown.length > 0 && <div className="pk-prov">{provider.label || agent.name}</div>}
                    {shown.map(m => <button key={m.id} className="pk-row pk-model" aria-pressed={isChecked(agent.id, m.id)}
                      aria-label={modelName(m) + (m.visible ? '' : ', hidden')} disabled={agent.state !== 'ready'}
                      title={m.id + (m.visible ? '' : ' · hidden') + ' · ⇧Click: ' + (m.favorite ? 'Remove from favorites' : 'Add to favorites')}
                      onClick={e => e.shiftKey ? star(agent.id, m) : pick(agent.id, m.id, true)}>
                      <span className="pk-ck" aria-hidden="true">{isChecked(agent.id, m.id) && <PaperIcon name="check" />}</span>
                      <span className="t"><b>{m.name || m.label}</b>{m.tag && <small>{m.tag}</small>}</span>
                    </button>)}
                    {!searching && shown.length < models.length && <button className="pk-more"
                      onClick={() => setExpanded(s => new Set(s).add(key))}>{models.length - shown.length} older</button>}
                  </Fragment>;
                })}
                {!!hiddenProviders && <button className="pk-more pk-hidden" onClick={() => { closePicker(); openSettings('models'); }}>
                  {hiddenProviders} hidden · Settings</button>}
              </Fragment>;
            })}
            {searching && !groups.length && <p className="pk-note">No model matches “{query.trim()}”.</p>}
          </div>
          <div className="pk-col pk-effort">
            <div className="pk-eff__h"><span>Reasoning</span>{effort && <b>{effortLabel(effort)}</b>}</div>
            {choice && answer?.efforts.length && effort ? <>
              <div className="pk-eff" role="radiogroup" aria-label="Reasoning"
                style={{ '--n': answer.efforts.length, '--i': answer.efforts.indexOf(effort) } as React.CSSProperties}>
                <span className="pk-eff__fill" aria-hidden="true" />
                {answer.efforts.map((value, i) => <button key={value} role="radio" disabled={providerDisabled || current?.state !== 'ready'}
                  aria-checked={effort === value} aria-label={effortLabel(value)} data-on={i <= answer.efforts.indexOf(effort) ? '' : undefined}
                  onClick={() => onChoose({ ...choice, effort: value })}><i /></button>)}
              </div>
              <div className="pk-eff__ends"><span>Quicker</span><span>Deeper</span></div>
              <p className="pk-eff__note">{effortNotes[effort]}</p>
            </> : <p className="pk-note">{current ? current.name + ' picks its own reasoning.' : 'Choose an agent.'}</p>}
          </div>
        </div>
        {actionError && <p role="alert" className="pk-note">{actionError}</p>}
        <div className="pk-foot"><span className="pk-sum">{current?.name} · {modelLabel}{effort && ' · ' + effortLabel(effort)}</span>
          <span className="pk-note2">{existingChat ? 'A new agent gets this whole chat as context.' : 'default for new chats'}</span>
          <kbd className="pk-esc">esc</kbd></div>
      </Popover>}
      {settings && <Popover open={open} onClose={closePicker} anchorRef={anchor} placement="bottom-end" label={settings.menuLabel}
        role="menu" className="kb-menu kb-agentmenu" onKeyDown={moveFocus} scope="pane" width={340}>
        <div className="kb-agentmenu__search">
          <Icon name="search" size={13} />
          <input ref={search} type="search" aria-label="Search models" placeholder="Search models, hidden ones too" value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); }
            }} />
        </div>
        {!agents && <p className="kb-agentmenu__note">Agents couldn’t be read. Try again in a moment.</p>}
        {settings?.topItems && !searching && (
          <div className="kb-agentmenu__group kb-agentmenu__top" role="group" aria-label="Options">
            {settings.topItems.map((t) => (
              <button key={t.id} type="button" role="menuitemradio" tabIndex={-1} className="kb-menu__item kb-agentmenu__item" aria-checked={t.checked}
                onClick={() => { closePicker(); anchor.current?.focus({ preventScroll: true }); t.onPick(); }}>
                <span className="kb-menu__label">{t.label}</span>
                {t.checked && <Icon name="check" size={14} />}
              </button>
            ))}
          </div>
        )}
        {favoriteRows.length > 0 && (
          <div className="kb-agentmenu__group kb-agentmenu__favorites" role="group" aria-label="Favorites">
            <div className="kb-agentmenu__head"><b>Favorites</b></div>
            {favoriteRows.map(({ agent, model }) => (
              <div key={`fav-${agent.id}:${model.id}`} className="kb-agentmenu__favrow">
                <EngineBadge engine={agent.id} size={16} />
                {item(agent, model, undefined, true)}
              </div>
            ))}
          </div>
        )}
        {groups}
        {actionError && <p role="alert" className="kb-agentmenu__note">{actionError}</p>}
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
          <button type="button" role="menuitem" tabIndex={-1} className="kb-menu__item"
            onClick={() => { closePicker(); openEditModels(choice ? { engine: choice.engine } : undefined); }}>
            <Icon name="editModels" size={14} /><span className="kb-menu__label">Edit models…</span>
          </button>
        </div>
      </Popover>}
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

const effortNotes: Record<string, string> = {
    minimal: 'Answers at once. For lookups and short facts.', low: 'A quick look before answering.', medium: 'Balanced. Good for most questions.',
    high: 'Thinks longer. For comparisons, plans and long sources.', xhigh: 'The slowest. For proofs and hard multi-step work.',
  };

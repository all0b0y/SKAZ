import { useEffect, useMemo, useRef, useState } from 'react';
import { isDom, isNode } from '../../lib/isDom';
import type { KbModelChange } from '../../api/kb/types.gen';
import { matchesModel, modelName, sectionsOf } from '../composer/modelCatalog';
import { useAgents, useServices, useUi } from '../state/context';
import { Button, Icon, Switch } from '../ui';
import { ProviderIcon } from '../ui/ProviderIcon';


/** Each agent owns its own visibility choices, even for the same provider and model id. */
export function ProviderModels() {
  const agents = useAgents(s => s.agents);
  const { agents: store } = useServices();
  const openEditor = useUi(s => s.openEditModels);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [hidden, setHidden] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const catalog = useMemo(() => agents?.agents.flatMap(agent => sectionsOf(agent).map(section => ({
    ...section, agent, key: agent.id + '/' + section.provider.id,
  }))) ?? [], [agents]);
  const search = query.trim();
  const found = search ? catalog.flatMap(entry => {
    const matches = entry.provider.label.toLocaleLowerCase().includes(search.toLocaleLowerCase());
    const models = matches ? entry.models : entry.models.filter(m => matchesModel(search, entry.agent, m));
    return matches || models.length ? [{ ...entry, models }] : [];
  }) : catalog;
  const shown = catalog.filter(entry => entry.provider.visible);
  const folded = catalog.filter(entry => !entry.provider.visible);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const panel = input.current?.closest('[data-pane=settings]');
      if (!panel || !isNode(event.target) || !panel.contains(event.target) || event.defaultPrevented || event.key !== '/'
          || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
          || (isDom(event.target, HTMLElement) && event.target.closest('input, textarea, select, [contenteditable]'))) { return; }
      event.preventDefault();
      input.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  async function save(change: KbModelChange) {
    setBusy(true);
    setError('');
    try {
      const result = await store.getState().changeModels([change]);
      if (!result.ok) { setError(result.error); }
    } finally { setBusy(false); }
  }

  const row = ({ key, agent, provider, models }: typeof catalog[number]) => {
    const open = search ? !expanded.has(key) : expanded.has(key);
    const target = { engine: agent.id, provider: provider.id };
    return (
      <div key={key} className="set-row s51-p" role="group" aria-label={provider.label + ' · ' + agent.name}>

          <button type="button" aria-expanded={open} className="s51-p__l" onClick={() => {
            const next = new Set(expanded);
            if (next.has(key)) { next.delete(key); } else { next.add(key); }
            setExpanded(next);
          }}>
            <span className="s51-chev"><Icon name="chevronRight" size={14} /></span>
            <ProviderIcon name={provider.label} provider={provider.id} size={18} />
            <span className="s51-p__t"><b>{provider.label}</b><small>{agent.name}</small></span>
          </button>
          <div className="set-row__c"><span className="s51-n tnum">{provider.shown}<span>/{provider.total || models.length}</span></span>
          <Switch label={provider.label + ' in the model picker'} checked={provider.visible} disabled={busy}
            onChange={value => void save({ kind: 'provider', ...target, value })} />
        </div>
        {open && <div className="s51-ms">
          {!provider.visible && <p className="kb-shint">Connected, but not in the model picker. Your model choices are saved.</p>}
          {models.map(model => <div key={model.id} className="s51-m">
            <span className="s51-m__t"><b>{modelName(model)}</b>{model.id !== modelName(model) && <small>{model.id}</small>}</span>
            <Switch label={modelName(model) + ' in the picker'} checked={model.selected} disabled={busy}
              onChange={value => void save({ kind: 'model', engine: agent.id, model: model.id, value })} />
          </div>)}
          {models.length > 0 && <Button size="sm" variant="quiet" onClick={() => openEditor(target)}>Models…</Button>}
        </div>}
      </div>
    );
  };
  if (!agents) { return null; }
  return (
    <section aria-label="Providers and models" className="set-g s51-pv">
      <div className="s51-pv__h">
        <h4 className="set-grp">Providers and models</h4>
        <span className="t-meta tnum">{shown.length} in the picker · {folded.length} hidden</span>
      </div>
      <label className="s51-q">
        <Icon name="search" size={14} />
        <input type="search" aria-label="Find a model or a provider" placeholder="Find a model or a provider"
          ref={input} value={query} autoComplete="off" spellCheck={false}
          onChange={event => { setQuery(event.target.value); setExpanded(new Set()); }}
          onKeyDown={event => {
            if (event.key === 'Escape' && query) {
              event.stopPropagation(); event.preventDefault(); setQuery(''); setExpanded(new Set());
            }
          }} />
        <kbd>/</kbd>
      </label>
      {error && <p className="kb-inline-error" role="alert">{error}</p>}
      {search ? <>
        <p role="status" className="kb-shint">
          {found.length ? `${found.length} ${found.length === 1 ? 'provider' : 'providers'}${found.some(entry => !entry.provider.visible) ? ' · hidden providers included' : ''}`
            : `No model or provider matches “${search}”.`}
        </p>
        {found.length > 0 && <div className="set-list s51-list">{found.map(row)}</div>}
      </> : <>
        {shown.length > 0 && <div className="set-list s51-list">{shown.map(row)}</div>}
        {folded.length > 0 && <>
          <button type="button" className="s51-fold" aria-expanded={hidden} onClick={() => setHidden(!hidden)}>
            Hidden · {folded.length}<small>Connected, but not in the model picker</small>
          </button>
          {hidden && <div className="set-list s51-list">{folded.map(row)}</div>}
        </>}
        {!catalog.length && <p className="kb-shint">Connect an agent to see its models.</p>}
      </>}
    </section>
  );
}

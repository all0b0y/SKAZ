import { useState } from 'react';
import type { KbAgent } from '../../api/kb/types.gen';
import { modelName, sectionsOf } from '../composer/modelCatalog';
import { useAgents, useServices, useUi } from '../state/context';
import { Button } from '../ui';
import './manageAgent.css';

export function ManageAgent({ agent, id }: { agent: KbAgent; id: string }) {
  const { agents } = useServices();
  const isDefault = useAgents(s => s.agents?.default === agent.id);
  const edit = useUi(s => s.openEditModels);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selected = agent.last_choice?.model ?? agent.current_model;
  const model = agent.models.find(m => m.id === selected);
  async function makeDefault() {
    setBusy(true);
    const result = await agents.getState().setDefault(agent.id);
    setError(result.ok ? '' : result.error);
    setBusy(false);
  }
  return (
    <section id={id} className="kb-manage-agent" aria-label={agent.name + ' settings'}>
      <div>
        <div>
          <strong>New chats</strong>
          <p className="kb-srow__hint">{model ? modelName(model) : selected || 'As set in the agent'}</p>
        </div>
        {isDefault ? <span className="kb-muted">Default agent</span> :
          <Button size="sm" busy={busy} disabled={busy} onClick={() => void makeDefault()}>Make default</Button>}
      </div>
      {error && <p role="alert" className="kb-inline-error">{error}</p>}
      {sectionsOf(agent).map(({ provider, models }) => (
        <div key={provider.id}>
          <div>
            <strong>{provider.label}</strong>
            <p className="kb-srow__hint">{provider.visible
              ? `${provider.shown} of ${provider.total || models.length} in the picker`
              : 'Hidden from the model picker'}</p>
          </div>
          {models.length > 0 && <Button size="sm" variant="quiet"
            onClick={() => edit({ engine: agent.id, provider: provider.id })}>Models…</Button>}
        </div>
      ))}
    </section>
  );
}

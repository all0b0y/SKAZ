import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../ui';
import { EngineBadge } from '../ui/EngineBadge';
import { springEasing } from '../ui/ActiveTab';
import { useMotionLevel, useStillIndicators } from '../ui/motionLevel';
import { AgentPicker } from '../composer/AgentPicker';
import { modelName } from '../composer/modelCatalog';
import { errorText } from '../api/client';
import type { EngineId } from '../api/names';
import { startingChoice } from '../state/agents';
import type { AgentChoice } from '../state/chats';
import { useAgents, useServices } from '../state/context';
import { providerEnabled } from '../state/modelAvailability';

const reach = springEasing(.3, .12);
type TileInput = 'keyboard' | 'pointer';

export function AgentTiles({ label, onSetup }: { label: string; onSetup: (input: TileInput) => void }) {
  const { agents, client } = useServices();
  const catalog = useAgents(s => s.agents);
  const readError = useAgents(s => s.error);
  const level = useMotionLevel();
  const still = useStillIndicators();
  const grid = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  // Serialize writes so fast arrow keys reach the catalog in order, and update the radio
  // immediately while a previous preference is being saved.
  const writes = useRef(Promise.resolve());
  const request = useRef(0);
  const [pending, setPending] = useState<EngineId | null>(null);
  const selected = pending ?? catalog?.default;
  const transition = useRef<{ from?: EngineId; to: EngineId; input: TileInput } | null>(null);
  useLayoutEffect(() => {
    const move = transition.current;
    transition.current = null;
    const root = grid.current;
    if (!root) { return; }
    root.querySelectorAll('.kb-agenttile__fill, .kb-agenttile__mark').forEach(el => el.getAnimations?.().forEach(a => a.cancel()));
    if (still || !move || move.input === 'keyboard' || selected !== move.to) { return; }
    for (const [id, entering] of [[move.from, false], [move.to, true]] as const) {
      const tile = root.querySelector<HTMLElement>('[data-agent="' + id + '"]');
      const opacity = entering ? [0, 1] : [1, 0];
      tile?.querySelector('.kb-agenttile__fill')?.animate?.({ opacity }, { duration: entering ? 160 : 120, easing: 'ease-out' });
      if (level === 'full') {
        tile?.querySelector('.kb-agenttile__mark')?.animate?.({
          opacity, transform: entering ? ['scale(.4)', 'scale(1)'] : ['scale(1)', 'scale(.6)'],
        }, entering ? { ...reach, delay: 60, fill: 'backwards' } : { duration: 120, easing: 'cubic-bezier(.4,0,1,1)' });
      }
    }
  }, [selected, level, still]);

  if (!catalog) {
    return readError ? <div role="alert">{readError} <button type="button" onClick={() => void agents.getState().refresh()}>Try again</button></div>
      : <span className="kb-muted" role="status">Reading…</span>;
  }
  const ready = catalog.agents.filter(a => a.state === 'ready');
  function choose(id: EngineId, input: TileInput) {
    if (id === selected) { return; }
    setError('');
    transition.current = { from: selected, to: id, input };
    setPending(id);
    const sequence = ++request.current;
    writes.current = writes.current.then(async () => {
      const result = await agents.getState().setDefault(id);
      if (request.current === sequence) {
        setPending(null);
        if (!result.ok) { setError(result.error); }
      }
    });
  }
  function remember(choice: AgentChoice) {
    setError('');
    writes.current = writes.current.then(async () => {
      try {
        await client.call('PUT /kb/chats/last-choice', { body: choice });
        agents.getState().noteLastChoice(choice.engine, choice.model, choice.effort);
      } catch (error_) { setError(errorText(error_)); }
    });
  }
  const tabStop = ready.find(a => a.id === selected) ?? ready[0];
  return <>
    <div ref={grid} role="radiogroup" aria-label={label} className="kb-agenttiles">
      {ready.map((agent, index) => {
        const checked = selected === agent.id;
        const choice = startingChoice(catalog, agent.id);
        const model = agent.models.find(m => m.id === choice.model);
        const text = model ? modelName(model) : 'As set in ' + agent.name.replace(/ Agent$/, '');
        const count = agent.models.filter(m => m.visible && providerEnabled(agent, m.provider)).length;
        return <AgentPicker key={agent.id} choice={choice} onChoose={remember} existingChat={false}
          settings={{ menuLabel: 'Chat model for ' + agent.name, buttonLabel: agent.name, buttonText: text,
            buttonEngine: agent.id, testId: 'agent-tile', tile: { engine: agent.id, active: checked, button: (
              <button type="button" role="radio" className="kb-agenttile" data-agent={agent.id}
                tabIndex={agent.id === tabStop?.id ? 0 : -1} aria-checked={checked} aria-label={agent.name}
                aria-describedby={'kb-agent-model-' + agent.id} aria-haspopup={checked ? 'menu' : undefined}
                onClick={e => choose(agent.id, e.detail === 0 ? 'keyboard' : 'pointer')} onKeyDown={e => {
                  const stops = new Map([
                    ['ArrowRight', index + 1], ['ArrowLeft', index - 1], ['ArrowDown', index + 3], ['ArrowUp', index - 3],
                    ['Home', 0], ['End', ready.length - 1],
                  ]);
                  const position = stops.get(e.key);
                  if (position === undefined) { return; }
                  e.preventDefault();
                  const next = ready[position];
                  if (!next) { return; }
                  grid.current?.querySelector<HTMLButtonElement>('[data-agent="' + next.id + '"]')?.focus({ preventScroll: true });
                  choose(next.id, 'keyboard');
                }}>
                <span className="kb-agenttile__fill" aria-hidden="true" />
                <span className="kb-agenttile__mark" aria-hidden="true"><Icon name="check" size={11} /></span>
                <EngineBadge engine={agent.id} size={22} />
                <span className="kb-agenttile__name">{agent.name}</span>
                <span className="kb-agenttile__model" id={'kb-agent-model-' + agent.id}>{text}</span>
                <span className="kb-agenttile__count">{count} of {agent.models.length} models</span>
              </button>) } }} />;
      })}
      <button type="button" className="kb-agenttile kb-agenttile--more" onClick={e => onSetup(e.detail === 0 ? 'keyboard' : 'pointer')}>
        <span className="kb-agenttile__plus">+{catalog.agents.length - ready.length}</span>
        <span className="kb-agenttile__name">More agents</span>
        <span className="kb-agenttile__model">Accounts &amp; keys →</span>
      </button>
    </div>
    {error && <span role="alert" className="kb-inline-error kb-inline-error--flat">{error}</span>}
  </>;
}

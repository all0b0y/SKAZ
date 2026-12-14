import { useRef, useState } from 'react';
import { useStore } from 'zustand';
import type { KbChatSearchRules, KbSourceRef } from '../../api/kb/types.gen';
import { useLoad } from '../document/useLoad';
import { newChatRules } from '../searchRules/ChatSearchPanel';
import { searchSettingsStore } from '../searchRules/sites';
import { useChats, useLibrary, useServices } from '../state/context';
import { Popover, Segmented } from '../ui';
import './home.css';

type Mode = NonNullable<KbChatSearchRules['mode']>;
const modes = [
  { value: 'library', label: 'Library', subject: 'your library' },
  { value: 'materials', label: 'Materials', subject: 'your materials' },
  { value: 'wiki', label: 'Wiki', subject: 'your wiki' },
  { value: 'agent', label: 'Agent', subject: 'the agent' },
] as const;

const materialCount = (n: number) => n + (n === 1 ? ' material' : ' materials');

function useHomeRules() {
  const { client } = useServices();
  const settings = useStore(searchSettingsStore(client), (s) => s.rules);
  const draft = useChats((s) => s.draftSearchRules);
  return settings ? newChatRules(settings, draft) : null;
}

export function HomeSheet() {
  const { chats, client } = useServices();
  const current = useHomeRules();
  const mode = current?.mode ?? 'library';
  const selected = current?.sources_only ? current.sources : [];
  const [open, toggle] = useState(false);
  const [query, search] = useState('');
  const anchor = useRef<HTMLButtonElement>(null);
  const count = useLibrary((s) => s.materialTotal);
  const lookup = useLoad(open ? query : null, async () => {
    const [folders, topics] = await Promise.all([
      client.call('GET /kb/folders', { query: { q: query, limit: 40 } }),
      client.call('GET /kb/mentions', { query: { q: query, limit: 40 } }),
    ]);
    return { folders, topics: topics.pages.filter((p) => p.kind === 'concept') };
  });

  function change(next: Mode, sources: Array<KbSourceRef>) {
    if (!current) { return; }
    const keep = (s: KbSourceRef) => next === 'library' || (next === 'wiki' ? s.kind === 'page' :
      next === 'materials' && s.kind !== 'page');
    const chosen = sources.filter(keep);
    chats.getState().setDraftSearchRules({ ...current, mode: next, sources: chosen, sources_only: chosen.length > 0,
      excluded: current.excluded.filter((s) => keep(s) && !chosen.some((p) => p.id === s.id)) });
    toggle(false);
  }
  const label = selected.length ? selected.map((s) => s.title || s.id).join(', ') : modes.find((m) => m.value === mode)?.subject ?? modes[0].subject;
  return <div className="kb-home">
    <h1>Ask {mode === 'agent' ? label :
      <button type="button" ref={anchor} onClick={() => toggle(!open)} disabled={!current}
        aria-label={'Choose a folder or topic · ' + label} aria-expanded={open}>{label}</button>}</h1>
    <Segmented label="Answer from" value={mode} options={modes.map(({ value, label }) => ({ value, label, disabled: !current }))}
      onChange={(value) => change(value, selected)} />
    <Popover anchorRef={anchor} scope="window" width={340} open={open} onClose={() => toggle(false)} label="Choose a folder or topic">
      <div className="kb-home-scope">
        <input autoFocus maxLength={200} aria-label="Find a folder or topic" value={query} onChange={(e) => search(e.target.value)}
          placeholder="Find a folder or topic" />
        <button type="button" onClick={() => change('library', [])}>Whole library <small>{materialCount(count)}</small></button>
        {lookup.state.load === 'error' && <p role="alert">{lookup.state.error}</p>}
        {lookup.state.value?.folders.map((f) => <button type="button" key={f.id} onClick={() =>
          change(mode === 'wiki' ? 'library' : mode, [{ kind: 'folder', id: f.id, title: f.name }])}>
          {f.name}<small>{materialCount(f.material_count)}</small></button>)}
        {lookup.state.value?.topics.map((p) => <button type="button" key={p.id} onClick={() =>
          change(mode === 'materials' ? 'library' : mode, [{ kind: 'page', id: p.id, title: p.title }])}>
          {p.title}<small>Topic</small></button>)}
      </div>
    </Popover>
  </div>;
}

export function HomeQuestions({ ask, disabled }: { ask: (q: string) => void; disabled: boolean }) {
  const current = useHomeRules();
  const mode = current?.mode ?? 'library';
  const materials = useLibrary((s) => s.materials);
  const focused = current?.sources_only ? current.sources[0]?.title : null;
  const title = mode === 'agent' || mode === 'wiki' ? null : materials.find((m) => m.status === 'ready')?.title;
  const topic = focused || title;
  const prompts = topic ? ['Summarise “' + topic + '”', 'Test me on the main ideas', 'What should I read next?'] :
    mode === 'agent' ? ['Help me plan a study session', 'How can I practise active recall?'] :
      ['What have I studied recently?', 'Which ideas are connected?', 'Help me review'];
  return <div className="kb-home-questions">
    {prompts.map((q) => <button type="button" key={q} disabled={disabled} title={q} onClick={() => ask(q)}>{q}</button>)}
  </div>;
}

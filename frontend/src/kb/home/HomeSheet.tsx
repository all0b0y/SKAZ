import { useReducedMotion } from '../ui/motionLevel';
import { PaperIcon } from '../paper/Icon';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import type { KbChatSearchRules, KbSourceRef } from '../../api/kb/types.gen';
import { useLoad } from '../document/useLoad';
import { newChatRules } from '../searchRules/ChatSearchPanel';
import { searchSettingsStore } from '../searchRules/sites';
import { useChats, useLibrary, useServices } from '../state/context';
import { Popover } from '../ui';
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


let introDone = false;

function ModeWord({ word }: { word: string }) {
  const reduced = useReducedMotion();
  const [text, show] = useState(word);
  useEffect(() => {
    if (reduced || document.hidden) { show(word); return; }
    const glyphs = '·•∙●○◦';
    let k = 0;
    const timer = window.setInterval(() => {
      k += 1;
      const fixed = Math.floor(k / 2);
      if (fixed >= word.length || document.hidden) { clearInterval(timer); show(word); return; }
      show(Array.from(word, (char, i) => i < fixed ? char : glyphs[(i + k) % glyphs.length]).join(''));
    }, 26);
    return () => clearInterval(timer);
  }, [word, reduced]);
  return <span className="hm-word">{text}</span>;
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
  const [preview, setPreview] = useState<Mode>();
  const ink = useRef<HTMLSpanElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    const selected = rail.current?.querySelector<HTMLButtonElement>('[aria-checked=true]');
    const move = () => {
      if (ink.current && selected) {
        ink.current.style.width = `${selected.offsetWidth}px`;
        ink.current.style.transform = `translateX(${selected.offsetLeft}px)`;
      }
    };
    move();
    if (!rail.current || !window.ResizeObserver) { return; }
    const observer = new ResizeObserver(move);
    observer.observe(rail.current);
    return () => observer.disconnect();
  }, [mode]);
  useEffect(() => {
    if (introDone || reduced || mode !== 'library') { return; }
    const seq = ['materials', 'wiki', 'agent', 'library'] as const;
    const timers = seq.map((word, i) => window.setTimeout(() => {
      introDone = true;
      if (!document.hidden && !rail.current?.matches(':hover')) { setPreview(word); }
    }, 1300 + i * 620));
    return () => timers.forEach(clearTimeout);
  }, [reduced, mode]);
  return <>
    <h1 className="hm-title" aria-live="polite"><span className="hm-ask">Ask your</span>{' '}
      <button type="button" ref={anchor} onClick={() => toggle(!open)} disabled={!current || mode === 'agent'}
        aria-label={'Choose a folder or topic · ' + label} aria-expanded={open}>
        <ModeWord word={preview ?? mode} />
      </button>
    </h1>
    <div className="hm-modes" role="radiogroup" aria-label="Answer from" ref={rail} onPointerLeave={() => setPreview(undefined)}>
      <span className="hm-modes__ink" aria-hidden="true" ref={ink} />
      {modes.map(({ value, label }) => <button type="button" key={value} className="hm-mode" role="radio"
        aria-checked={mode === value} disabled={!current} onPointerEnter={() => setPreview(value)}
        onClick={() => { setPreview(undefined); change(value, selected); }}>{label}</button>)}
    </div>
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
  </>;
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
  return <div className="hm-chips">
    {prompts.map((q) => <button className="chip line" type="button" key={q} disabled={disabled} title={q} onClick={() => ask(q)}><PaperIcon name="sparkle" />{q}</button>)}
  </div>;
}

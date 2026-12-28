// What a test will be about, before its questions are written. The New dialog and the card in a chat
// share it, so the user changes the same thing in both places.
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../core';
import type { KbTestPlan } from '../types';
import './testPlan.css';

type Kind = KbTestPlan['types'][number];
const KINDS: ReadonlyArray<[Kind, string]> = [['choice', 'One answer'], ['multi', 'Several answers'],
  ['short', 'Short answer'], ['open', 'Open answer']];
const MAX_TOPICS = 12;

/** The plan without blank rows; `null` while it can't be used. */
export function readyPlan(plan: KbTestPlan): KbTestPlan | null {
  const about = plan.about.trim();
  const topics = [...new Set(plan.topics.map(topic => topic.trim()).filter(Boolean))];
  return about && topics.length && plan.types.length && plan.count > 0 ? { ...plan, about, topics } : null;
}

/** The changed plan as the user's answer: the agent and the chat's history read the same words. */
export function planWords(plan: KbTestPlan, wish: string) {
  const kinds = KINDS.flatMap(([kind, label]) => plan.types.includes(kind) ? [label.toLowerCase()] : []);
  return `Make the test like this. ${plan.about}\nTopics: ${plan.topics.join('; ')}.\nQuestions: ${plan.count}. `
    + `Types: ${kinds.join(', ')}.` + (wish.trim() ? `\nAlso: ${wish.trim()}` : '');
}

export function TestPlan({ plan, onChange, disabled, max }: {
  plan: KbTestPlan; onChange: (plan: KbTestPlan) => void; disabled: boolean; max: number;
}) {
  const [topic, setTopic] = useState('');
  const [count, setCount] = useState<string>();
  const about = useRef<HTMLTextAreaElement>(null);
  const adding = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const field = about.current;
    if (!field) {return;}
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + 'px';
  }, [plan.about]);
  const setTopics = (topics: Array<string>) => onChange({ ...plan, topics });
  function add() {
    if (topic.trim()) {setTopics([...plan.topics, topic.trim()]);}
    setTopic('');
  }
  function settle(value: number) {
    setCount(undefined);
    onChange({ ...plan, count: Math.min(max, Math.max(1, value)) });
  }
  return <div className="tplan">
    <textarea ref={about} className="tplan__about" rows={1} maxLength={300} disabled={disabled}
      aria-label="What the test is about" value={plan.about}
      onChange={e => onChange({ ...plan, about: e.target.value.replaceAll('\n', ' ') })}/>
    <span className="tplan__l">Topics</span>
    <ul className="tplan__topics">
      {plan.topics.map((item, index) => <li key={index}>
        <input value={item} maxLength={160} disabled={disabled} aria-label={'Topic ' + (index + 1)}
          onChange={e => setTopics(plan.topics.map((old, at) => at === index ? e.target.value : old))}
          onBlur={() => { if (!item.trim()) {setTopics(plan.topics.filter((_, at) => at !== index));} }}/>
        <button type="button" className="ib" disabled={disabled || plan.topics.length === 1}
          aria-label={'Remove ' + (item || 'topic ' + (index + 1))}
          onClick={() => { setTopics(plan.topics.filter((_, at) => at !== index)); adding.current?.focus(); }}><Icon name="x"/></button>
      </li>)}
      {plan.topics.length < MAX_TOPICS && <li className="is-new"><Icon name="plus"/>
        <input ref={adding} value={topic} maxLength={160} disabled={disabled} placeholder="Add a topic" aria-label="Add a topic"
          onChange={e => setTopic(e.target.value)} onBlur={add}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) {return;}
            e.preventDefault();
            add();
          }}/>
      </li>}
    </ul>
    <div className="tplan__row">
      <div><span className="tplan__l">Questions</span>
        <div className="tplan__n" role="group" aria-label="How many questions">
          <button type="button" className="ib" disabled={disabled || plan.count <= 1} aria-label="Fewer questions" onClick={() => settle(plan.count - 1)}><Icon name="minus"/></button>
          <input inputMode="numeric" aria-label="Questions" disabled={disabled} value={count ?? plan.count}
            onChange={e => {
              const digits = e.target.value.replaceAll(/\D/g, '').slice(0, 2);
              setCount(digits);
              if (Number(digits) >= 1 && Number(digits) <= max) {onChange({ ...plan, count: Number(digits) });}
            }}
            onBlur={() => settle(count === undefined || !count ? plan.count : Number(count))}/>
          <button type="button" className="ib" disabled={disabled || plan.count >= max} aria-label="More questions" onClick={() => settle(plan.count + 1)}><Icon name="plus"/></button>
        </div>
      </div>
      <div><span className="tplan__l">Types</span>
        <div className="tplan__k" role="group" aria-label="Question types">{KINDS.map(([kind, label]) => {
          const on = plan.types.includes(kind);
          return <button type="button" key={kind} aria-pressed={on} disabled={disabled || (on && plan.types.length === 1)}
            onClick={() => onChange({ ...plan, types: KINDS.flatMap(([id]) => (id === kind ? !on : plan.types.includes(id)) ? [id] : []) })}>{label}</button>;
        })}</div>
      </div>
    </div>
  </div>;
}

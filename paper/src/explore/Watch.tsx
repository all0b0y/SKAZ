import { useEffect, useState } from 'react';
import { go, Icon, Popover, report, toast } from '../core';
import { isPageHidden } from '../shared/visibility';
import { useScience } from '../shared/science';
import type { KbTopic, KbTopicWatch } from '../types';
import type { Allow } from './consent';
import { KeyOffer } from './KeyOffer';
import { Options } from '../shared/Options';
import { changeTopic, refreshTopics } from './topics';

type Every = KbTopicWatch['every'];
const rhythms = [['week', 'Weekly'], ['day', 'Daily']] as const satisfies ReadonlyArray<readonly [Every, string]>;
export const watched = (topic: Pick<KbTopic, 'watch'>) => !!topic.watch && !topic.watch.asleep;

/** SKAZ looks for new papers of this topic by itself. The catalogues are asked only after the user allowed it once. */
export async function watchTopic(topic: KbTopic, allow: Allow, every: Every = topic.watch?.every ?? 'week') {
  try {
    if (!await allow('Watch «' + topic.title + '» for new papers')) {return;}
    await changeTopic(topic.id, { watch: every });
    toast('Watching «' + topic.title + '» for new papers', 'ok', { label: 'Undo', onClick: async () => { await changeTopic(topic.id, { watch: 'off' }); } });
  } catch (error) { report(error); }
}
export async function stopWatching(topic: KbTopic) {
  const every = topic.watch?.every ?? 'week';
  try {
    await changeTopic(topic.id, { watch: 'off' });
    toast('«' + topic.title + '» is not watched any more', 'info', { label: 'Undo', onClick: async () => { await changeTopic(topic.id, { watch: every }); } });
  } catch (error) { report(error); }
}

const midnight = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
/** `at` is this week or the next one, so the name of the day is enough. */
export function nextCheck(at: string, now = new Date()) {
  const date = new Date(at);
  const days = Math.round((midnight(date) - midnight(now)) / 86_400_000);
  return date <= now ? 'soon' : days === 0 ? 'today' : days === 1 ? 'tomorrow' : date.toLocaleDateString('en', { weekday: 'long' });
}
/** Why the last check has not come to its end. SKAZ goes on with it by itself, or needs the user. */
function held(reason: KbTopicWatch['held_by']) {
  switch (reason) {
    case null: case undefined: return;
    case 'openalex_daily_limit': return 'The last check stopped at the daily limit of a catalogue and goes on later.';
    case 'provider_unavailable': return 'The catalogues did not answer. SKAZ tries again in a few minutes.';
    case 'agent_limit': return 'The usage limit of your model is reached. The last check goes on later, or with another model.';
    case 'agent_failed': return 'Your model did not answer. SKAZ tries again in a few minutes.';
    case 'decision_model_required': case 'agent_required': return 'The last check waits for a model that compares papers.';
    default: return 'The last check is not finished. SKAZ goes on with it later.';
  }
}

/** How a topic is watched: how often, when the next check is, and what it costs. */
export function Watching({ topic, allow }: { topic: KbTopic; allow: Allow }) {
  const science = useScience();
  const [busy, wait] = useState(false);
  const { watch } = topic;
  if (!watch) {return <></>;}
  const why = held(watch.held_by);
  const change = (every: Every) => { wait(true); void changeTopic(topic.id, { watch: every }).catch(report).finally(() => wait(false)); };
  if (watch.asleep) {
    return <div className="x-watch"><div className="x-watch__r"><span>SKAZ stopped looking<small>Three portions in a row were left unopened.</small></span>
      <button type="button" className="btn line sm" data-act="x-watch-on" disabled={busy} onClick={() => change(watch.every)}>Watch again</button></div></div>;
  }
  return <div className="x-watch">
    <div className="x-watch__r"><span>How often<small>Next check {watch.next_at ? nextCheck(watch.next_at) : 'soon'}, while SKAZ is open</small></span>
      <Options label="How often" items={rhythms} value={watch.every} choose={change} disabled={busy}/></div>
    {science.data?.enabled === false ? <div className="x-watch__r"><span>SKAZ has to ask the paper catalogues for this.</span>
      <button type="button" className="btn line sm" data-act="x-allow" onClick={() => void allow('Watch «' + topic.title + '» for new papers')}>Allow</button></div>
      : why && <div className="x-watch__r"><span>{why}</span>
        {(watch.held_by === 'decision_model_required' || watch.held_by === 'agent_required') && <button type="button" className="btn line sm" onClick={() => go('settings', { tab: 'models', row: 'decisions' })}>Settings</button>}
        {(watch.held_by === 'provider_unavailable' || watch.held_by === 'openalex_daily_limit') && <KeyOffer/>}</div>}
    <ul className="x-watch__l"><li>Looking in the catalogues is free. The model reads only what is new.</li>
      <li>At most 5 papers wait for you: a stronger one takes the place of a weaker one.</li>
      <li>Nothing new, no message. Three portions left unopened, and it stops and says so.</li></ul>
  </div>;
}

/** In the field of a watched topic. */
export function WatchChip({ topic, allow }: { topic: KbTopic; allow: Allow }) {
  const [at, open] = useState<HTMLElement>();
  const { watch } = topic;
  if (!watch) {return <></>;}
  const close = () => open(undefined);
  return <><button type="button" className="cmp-skills x-chip" data-act="x-watch" aria-haspopup="dialog" aria-expanded={!!at} data-tip="Watching for new papers" data-off={watch.asleep || undefined}
    onClick={event => open(at ? undefined : event.currentTarget)}><Icon name={watch.asleep ? 'bell' : 'bell-ring'}/><span>{watch.asleep ? 'Not watching' : rhythms.find(([every]) => every === watch.every)?.[1]}</span></button>
    {at && <Popover anchor={at} side="top" className="x-watching" label="Watching for new papers" onClose={close}>
      <b>Watching for new papers</b><Watching topic={topic} allow={allow}/>
      <button type="button" className="btn line sm" data-act="x-watch-off" onClick={() => { close(); void stopWatching(topic); }}>Stop watching</button></Popover>}</>;
}

const MINUTE = 60_000;
/** The checks go on in the background. A window left open looks again when one of them is due, and not before. */
export function useWatchClock(topics: ReadonlyArray<KbTopic> | undefined) {
  useEffect(() => {
    const times = (topics ?? []).flatMap(({ watch }) => watch?.next_at ? Date.parse(watch.next_at) : []);
    if (!times.length) {return;}
    // Longer waits do not fit into a timer. The window is drawn anew much earlier.
    const timer = setTimeout(() => { if (!isPageHidden()) {refreshTopics();} }, Math.min(Math.max(Math.min(...times) - Date.now(), 0) + MINUTE, 24 * 60 * MINUTE));
    return () => clearTimeout(timer);
  }, [topics]);
}

import { useEffect, useState } from 'react';
import { get, go, Icon, invalidate, report, send } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbStudyMarkIn, KbStudyUnclearItem, KbStudyUnclearList } from '../types';

type MarkProps = {
  blockId:string;
  item:{id:string; unclear?:boolean};
  disabled:boolean;
  onChange:(value:boolean)=>void;
};

export function MarkUnclear({blockId,item,disabled,onChange}:MarkProps) {
  const [pending, wait] = useState(false);
  async function toggle() {
    if (disabled || pending) {return;}
    wait(true);
    try {
      const body:KbStudyMarkIn = {item_ids:[item.id],mark:item.unclear ? 'clear' : 'unclear'};
      await send('POST','/kb/study/' + encodeURIComponent(blockId) + '/mark',body);
      onChange(!item.unclear);
      invalidate('study:deck:');
    } catch (error) {report(error);}
    finally {wait(false);}
  }
  return <button type="button" className="btn ghost sm sm-unclear-mark" aria-pressed={!!item.unclear}
    disabled={disabled || pending} onClick={() => void toggle()}>
    <Icon name={item.unclear ? 'circle-check' : 'circle-help'}/>Unclear
  </button>;
}

function ask(item:KbStudyUnclearItem) {
  const prompt = (item.kind === 'card' ? 'Объясни карточку: «' : 'Объясни вопрос: «') + item.question + '»';
  go('chats', {d:item.block_id ?? undefined, p:item.block_id ? undefined : item.page_id ?? undefined,
    title:item.title, prompt});
}

const calendar = new Intl.DateTimeFormat('en-GB', {day:'numeric',month:'short'});
function subtitle(item:KbStudyUnclearItem) {
  const at = item.marked_at ? Date.parse(item.marked_at) : Number.NaN;
  return Number.isFinite(at) ? item.title + ' · marked ' + calendar.format(at) : item.title;
}

export function Unclear() {
  const [items, set] = useState<Array<KbStudyUnclearItem>>();
  const [failed, fail] = useState(false);
  const [pending, wait] = useState(false);
  useEffect(() => {
    if (failed) {return;}
    let live = true;
    void get<KbStudyUnclearList>('/kb/study/unclear').then(
      result => {if (live) {set(result.items);}},
      () => {if (live) {fail(true);}},
    );
    return () => {live = false;};
  }, [failed]);
  async function clear(itemId:string) {
    if (pending) {return;}
    wait(true);
    try {
      const result = await send<KbStudyUnclearList>('POST','/kb/study/unclear/clear',{item_ids:[itemId]});
      set(result.items);
      invalidate('study:deck:');
    } catch (error) {report(error);}
    finally {wait(false);}
  }
  return <section className="sm-unclear" aria-label="Unclear">
    <div className="pg-sec"><h2>Unclear</h2></div>
    {failed ? <p role="alert">Couldn’t load unclear items. <button type="button" className="btn ghost sm"
      onClick={() => fail(false)}>Retry</button></p> :
      !items ? <AnimalLoader size="panel" label="Loading unclear items…"/> : !items.length ? <p role="status">Nothing marked unclear.</p> :
      items.map(item => <div key={item.item_id} className="m54-note">
        <span>{item.question}<small>{subtitle(item)}</small></span>
        <button type="button" className="btn sm" onClick={() => ask(item)}>Ask the agent</button>
        <button type="button" className="btn ghost sm" disabled={pending}
          onClick={() => void clear(item.item_id)}>Clear now</button>
      </div>)}
  </section>;
}

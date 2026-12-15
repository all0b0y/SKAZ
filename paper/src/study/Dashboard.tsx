import { Icon, useLook } from '../core';
import { Perch } from '../composer/Animals';
import type { KbStudyOverview, KbStudyRetention } from '../types';

import { plural } from '../reference/core';
import { DAYS, forecastHTML, meter, sparkHTML } from './reference';

export function Meter({value}: {value: number}) {
  return <span style={{display:'contents'}} dangerouslySetInnerHTML={{__html:meter(value)}}/>;
}

export function recall(stats?: KbStudyRetention) {
  return typeof stats?.value !== 'number' ? '—' : Math.round(stats.value * 100) + '%';
}

export function Exam({date,today}: {date?: string | null;today?: string}) {
  if (!date || !today) {return null;}
  const now = new Date(today + 'T12:00');
  const exam = new Date(date + 'T12:00');
  const days = Math.round((+exam - +now) / 86_400_000);
  if (days < 0 || !Number.isFinite(days)) {return null;}
  return <span>Exam on <b>{exam.toLocaleDateString('en-US', {month:'long',day:'numeric'})}</b> · {days ? days + (days === 1 ? ' day away' : ' days away') : 'today'}</span>;
}

export function Dashboard({stats, start, pending}: {stats: KbStudyOverview; start: (five: boolean) => void; pending: boolean}) {
  const look = useLook();
  const pets = look.animals ? look.zoo : [];
  const today = stats.forecast[0]?.day;
  const forecast = stats.forecast.map(({count}) => Number(count));
  const days = stats.forecast.map(({day}) => new Date(day + 'T12:00').toLocaleDateString('en', {weekday:'narrow'}));
  const recallHistory = stats.weeks.map(week => week.value);
  return <div className="sm-bento s50b">
    <section className="sm-card s50-now">
      <div className="s50-now__t"><span className="s50-now__n tnum">{stats.ready}</span>
        <div><b>{stats.ready === 1 ? 'card is' : 'cards are'} ready for you</b><small>about {plural(stats.estimated_minutes, 'minute', 'minutes')} · a few minutes is enough</small></div>
      </div>
      <div className="s50-now__acts">
        <button type="button" className="btn accent lg" data-act="sm-review" disabled={!stats.ready || pending} onClick={() => start(false)}><Icon name="play"/>Start<kbd>↵</kbd></button>
        <button type="button" className="btn line lg" data-act="s50-five" disabled={!stats.ready || pending} onClick={() => start(true)}>Just 5 cards</button>
      </div>
      {!!pets.length && <Perch className="s50-now__pet" size={12} cell={3} seed={7}/>}
    </section>
    <section className="sm-card s50-week">
      <div className="sm-card__h"><h2>This week</h2><span className="t-meta">{stats.active_days} {stats.active_days === 1 ? 'day' : 'days'} with cards · rest days count too</span></div>
      <ol className="s50w" aria-label="This week">{stats.week.map(({day, count}, i) => {
        const on = count > 0, now = day === today, later = today && day > today;
        return <li key={day} className={'s50w__d' + (now ? ' is-today' : '') + (later ? ' is-later' : '') + (on ? ' is-on' : '')}>
          <span className="s50w__p">{on ? (pets.length ?
            <Perch kind={pets[stats.week.slice(0,i).filter(d => d.count > 0).length % pets.length]} size={11} cell={4} seed={i + 3}/> :
            <i className="s50w__ink" aria-hidden="true"/>) : now ? <span className="s50w__q">today</span> : null}</span>
          <span className="s50w__l">{DAYS[i]}</span><span className="vh">{on ? 'studied' : now ? 'not yet' : later ? '' : 'rest'}</span>
        </li>;
      })}</ol>
    </section>
    <section className="sm-card">
      <div className="sm-card__h"><h2>How memory is holding</h2><span className="t-meta">12 weeks</span></div>
      <div className="sm-stat"><span className="sm-mid tnum">{recall(stats.retention)}</span><small>of reviews answered right · target 90%</small></div>
      <div style={{display:'contents'}} dangerouslySetInnerHTML={{__html:sparkHTML({recall:recallHistory, target:.9})}}/>
    </section>
    <section className="sm-card sm-wide">
      <div className="sm-card__h"><h2>What is coming</h2><span className="t-meta">{plural(stats.forecast_total, 'card', 'cards')} over two weeks · SKAZ spreads them out</span></div>
      <div style={{display:'contents'}} dangerouslySetInnerHTML={{__html:forecastHTML({forecast}, days)}}/>
    </section>
  </div>;
}

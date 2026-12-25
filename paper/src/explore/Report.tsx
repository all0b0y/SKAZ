import { go, Icon, send, useData } from '../core';
import type { Card } from '../chats/beside';
import { Face } from '../shared/face/Face';
import type { KbReportTopic, KbTopic, KbWatchReport, KbWatchReports } from '../types';
import type { Allow } from './consent';
import { Decision, isAside } from './decide';
import type { Decide } from './decide';
import { openPaper } from './panes';
import { foldedUnder } from './portions';
import { Same } from './SearchCard';
import { watchTopic } from './Watch';

/** What the checks brought. A report that no conversation has shown yet joins the one on screen. */
export const useReports = (chatId: string | undefined) => useData(chatId ? 'explore:reports:' + chatId : null,
  async () => (await send<KbWatchReports>('POST', '/kb/explore/reports', { chat_id: chatId })).items);

const names = (topics: ReadonlyArray<{ title: string }>) => topics.map(topic => '«' + topic.title + '»').join(', ');

type Props = { topics: ReadonlyArray<KbTopic>; decide: Decide; allow: Allow };
function OfTopic({ brought, topic, decide }: { brought: KbReportTopic; topic: KbTopic | undefined; decide: Decide }) {
  const { topic_id: id, papers } = brought;
  const open = (workId: string) => openPaper(id, workId);
  const under = foldedUnder(papers);
  const there = new Set(papers.map(item => item.work.id));
  const left = papers.filter(item => !isAside(item) && !(item.same_as && there.has(item.same_as)));
  return <section className="x-rep__t" aria-label={brought.title}>
    <button type="button" className="x-rep__h" onClick={() => go('explore', { t: id })}>{topic && <Face look={topic.face} size={34}/>}<b>{brought.title}</b><Icon name="arrow-right"/></button>
    {left.length ? <ul className="x-near">{left.map((item, i) => <li key={item.work.id} data-id={item.id}>
      <button type="button" className="t" onClick={() => open(item.work.id)}><b>{item.work.title}</b><small>{i === 0 && left.length > 1 && 'Start with this one. '}{item.origin.note || item.reason}</small></button>
      <Decision item={item} decide={decide}/>
      <Same papers={under.get(item.work.id) ?? []} decide={decide} open={open}/>
    </li>)}</ul> : <p className="t-meta">You decided about every paper of this check.</p>}
  </section>;
}

/** One message about every watched topic. */
export function Report({ report, topics, decide, allow }: Props & { report: KbWatchReport }) {
  const again = report.asleep.flatMap(({ topic_id: id }) => topics.find(topic => topic.id === id && topic.watch?.asleep) ?? []);
  const count = report.topics.length;
  return <section className="x-rep" data-report={report.id} aria-label="New papers in watched topics">
    <header className="x-find__h"><Icon name="bell-ring"/><span className="t">{count ? 'New papers in ' + count + (count === 1 ? ' watched topic' : ' watched topics') : 'Watching has stopped'}</span></header>
    {!!report.quiet.length && <p className="x-find__n">Nothing new in {names(report.quiet)}.</p>}
    {report.topics.map(brought => <OfTopic key={brought.topic_id} brought={brought} topic={topics.find(topic => topic.id === brought.topic_id)} decide={decide}/>)}
    {!!report.asleep.length && <p className="x-find__n">SKAZ stopped watching {names(report.asleep)}: three portions in a row were left unopened.</p>}
    {!!again.length && <div className="x-btns">{again.map(topic => <button type="button" className="btn line sm" key={topic.id} onClick={() => void watchTopic(topic, allow)}><Icon name="bell-ring"/>Watch «{topic.title}» again</button>)}</div>}
  </section>;
}

export const reportCards = (reports: ReadonlyArray<KbWatchReport> | undefined, props: Props): Array<Card> => (reports ?? []).map(report =>
  ({ key: report.id, at: Date.parse(report.created_at), node: <Report report={report} {...props}/> }));

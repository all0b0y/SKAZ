import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KbChatContextPart } from '../../api/kb/types.gen';
import { PaperIcon } from '../paper/Icon';
import { useReducedMotion } from '../ui/motionLevel';
import type { BbTokenCounts, BbUsage } from '../../api/bbCapabilities';
import { useServices } from '../state/context';
import { Button } from '../ui';
import { Popover } from '../ui/Popover';

const tokenRows: Array<[keyof BbTokenCounts, string]> = [
  ['input', 'Input'], ['output', 'Output'], ['cachedInput', 'Cached input'], ['reasoningOutput', 'Reasoning'],
  ['cacheReadInput', 'Cache read'], ['cacheWriteInput', 'Cache write'],
];
const count = (value: number | null | undefined) => value?.toLocaleString() ?? '—';

const compact = (tokens: number) => tokens >= 1000 ? Math.round(tokens / 1000) + 'k' : String(Math.round(tokens));
const sources: Array<[KbChatContextPart['kind'], string]> = [
  ['materials', 'Passages from materials'], ['wiki', 'Wiki pages'],
  ['web', 'Web search results'], ['skills', 'Skills and instructions'],
];

function breakdown(used: number, counters: Array<KbChatContextPart>) {
  const parts = sources.flatMap(([kind, label]) => {
    const chars = counters.find(row => row.kind === kind)?.characters;
    return chars ? [{ key: kind === 'web' ? 'tools' : kind, label, tokens: chars / 4 }] : [];
  });
  const remaining = used - parts.reduce((total, p) => total + p.tokens, 0);
  // The counters span the conversation, even after a provider compacts its window.
  if (!parts.length || remaining < 0) {
    return { estimated: false, segments: [{ key: 'chat', label: 'Used', tokens: used }] };
  }
  return { estimated: true, segments: [{ key: 'chat', label: 'This chat', tokens: remaining }, ...parts] };
}

export function ContextMeter({ chatId, cursor, onBranch }: {
  chatId: string; cursor: number | undefined; onBranch?: () => void;
}) {
  const { client, bridge: { bbCapability: call } } = useServices();
  const still = useReducedMotion();
  const panel = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  const ready = useRef(false);
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState(false);
  const [reading, setReading] = useState<{ usage: BbUsage | null; parts: Array<KbChatContextPart> }>();
  const usage = reading?.usage;
  useEffect(() => {
    if (!call) { return; }
    let live = true;
    const timer = window.setTimeout(() => {
      ready.current = true;
      void Promise.all([
        call({ op: 'usage.get', chatId }),
        client.call('GET /kb/chats/{chat_id}/context-parts', { path: { chat_id: chatId } })
          .then(result => result.parts, () => []),
      ]).then(([result, parts]) => {
        if (live) { setReading({ usage: result.kind === 'usage' ? result.usage : null, parts }); }
      }, () => { if (live) { setReading({ usage: null, parts: [] }); } });
    }, open || !ready.current ? 0 : 250);
    return () => { live = false; window.clearTimeout(timer); };
  }, [call, client, chatId, cursor, open]);

  const measurable = !!usage?.context;
  useLayoutEffect(() => {
    const pop = panel.current;
    if (!open || !measurable || !pop || still || document.hidden || !pop.animate) { return; }
    // ctx49.js enter: wipe the bar, then bring in the legend one row at a time.
    const animations: Array<Animation> = [];
    const track = pop.querySelector('.cx-big__t');
    if (track) {
      animations.push(track.animate([
        { clipPath: 'inset(0 100% 0 0 round 99px)' }, { clipPath: 'inset(0 0% 0 0 round 99px)' },
      ], { duration: 640, delay: 90, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'backwards' }));
    }
    pop.querySelectorAll('.cx-legend li').forEach((li, i) => animations.push(li.animate([
      { opacity: 0, transform: 'translateX(-6px)' }, { opacity: 1, transform: 'none' },
    ], { duration: 320, delay: 180 + i * 45, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'backwards' })));
    const stop = () => animations.forEach(animation => animation.cancel());
    document.addEventListener('visibilitychange', stop);
    return () => { document.removeEventListener('visibilitychange', stop); stop(); };
  }, [open, measurable, still]);

  const usedTokens = usage?.context?.usedTokens;
  const previous = useRef<number | undefined>(undefined);
  useEffect(() => {
    const before = previous.current;
    previous.current = usedTokens;
    const edge = anchor.current?.querySelector('.cx-edge__t');
    if (!edge?.animate || still || document.hidden || before === undefined || usedTokens === undefined || before === usedTokens) { return; }
    const pulse = edge.animate([{ filter: 'brightness(1.5)' }, { filter: 'none' }], { duration: 700, easing: 'ease-out' });
    const stop = () => pulse.cancel();
    document.addEventListener('visibilitychange', stop);
    return () => { document.removeEventListener('visibilitychange', stop); stop(); };
  }, [usedTokens, still]);

  if (!call) { return null; }
  const context = usage?.context;
  const used = context?.usedTokens ?? 0;
  const total = context?.windowTokens ?? 0;
  const free = Math.max(0, total - used);
  const pct = total > 0 ? Math.min(100, Math.round(used / total * 100)) : null;
  const answerSize = (usage?.last?.output ?? 0) + Math.max(0, (usage?.last?.input ?? 0) - (usage?.last?.cachedInput ?? 0));
  const room = answerSize > 0 && usage?.last?.output ? Math.floor(free / answerSize) : null;
  const status = pct === null ? '' : pct >= 95 ? 'Full' : pct >= 80 ? 'Almost full'
    : room ? 'Room for about ' + room + (room === 1 ? ' more answer' : ' more answers') : pct + '% full';
  const noCache = [usage?.total, usage?.last].every((row) => typeof row?.cacheReadInput !== 'number' && typeof row?.cacheWriteInput !== 'number');
  const close = () => { setOpen(false); setDetails(false); };
  const level = (pct ?? 0) >= 95 ? 'full' : (pct ?? 0) >= 80 ? 'high' : 'ok';
  const { estimated, segments } = breakdown(used, reading?.parts ?? []);
  const track = (className: string) => <span className={className} aria-hidden="true">
    {total > 0 && segments.map(segment => <i key={segment.key} data-k={segment.key}
      style={{ width: Math.min(segment.tokens / total * 100, 100).toFixed(2) + '%' }} />)}
  </span>;
  return <>
    <button ref={anchor} type="button" className="cx-edge" data-level={level} aria-haspopup="dialog" aria-expanded={open}
      aria-label={pct === null ? 'Context usage' : 'Context ' + pct + '% full'} onClick={() => open ? close() : setOpen(true)}>
      {track("cx-edge__t")}
    </button>
    <Popover open={open} onClose={close} anchorRef={anchor} placement="top-end" width={340} className="usw cxw cxw--edge"
      label="Context" >
      <div ref={panel} className="us cx-pop" data-style="edge" data-level={level}>
      <div className="cx-pop__h"><b>Context</b><span>{status}</span></div>
      {pct !== null ? <>
        <div className="cx-big" role="img" aria-label={status}>{track('cx-big__t')}
          <span className="cx-big__s"><span>0</span><span>{compact(total)} tokens</span></span>
        </div>
        <ul className="cx-legend">
          {segments.map(segment => <li key={segment.key} data-k={segment.key}>
            <i /><span>{segment.label}</span><b>{estimated && '≈'}{compact(segment.tokens)}</b>
          </li>)}
          <li data-k="free"><i /><span>Free</span><b>{compact(free)}</b></li>
        </ul>
        {pct >= 80 && onBranch && <p className="us__warn">A branch starts fresh and keeps this chat.{' '}
          <Button size="sm" onClick={() => { close(); onBranch(); }}>Branch</Button></p>}
      </> : <p>{usage === undefined ? 'Reading usage…' : 'Context usage is not reported by this agent.'}</p>}
      {(usage?.total || usage?.last) && <>
        <button type="button" className="us__more" aria-expanded={details} onClick={() => setDetails(!details)}>
          {details ? 'Hide details' : 'Details'}<PaperIcon name="chevron-down" />
        </button>
        <div className="us__fold" data-open={details} aria-hidden={!details}><div>
          <table><thead><tr><th>Tokens</th><th>This chat</th><th>Last answer</th></tr></thead>
            <tbody>{tokenRows.map(([key, label]) => noCache && (key === 'cacheReadInput' || key === 'cacheWriteInput')
              ? null : <tr key={key}><th scope="row">{label}</th><td>{count(usage.total?.[key])}</td>
                <td>{count(usage.last?.[key])}</td></tr>)}</tbody>
          </table>
          {noCache && <p className="us__note">Cache reads and writes are not reported by this agent.</p>}
        </div></div>
      </>}
      </div>
    </Popover>
  </>;
}

import { useEffect, useRef, useState } from 'react';
import type { BbTokenCounts, BbUsage } from '../../api/bbCapabilities';
import { useServices } from '../state/context';
import { Button } from '../ui';
import { Popover } from '../ui/Popover';

const tokenRows: Array<[keyof BbTokenCounts, string]> = [
  ['input', 'Input'], ['output', 'Output'], ['cachedInput', 'Cached input'], ['reasoningOutput', 'Reasoning'],
  ['cacheReadInput', 'Cache read'], ['cacheWriteInput', 'Cache write'],
];
const count = (value: number | null | undefined) => value?.toLocaleString() ?? '—';

export function ContextMeter({ chatId, cursor, onBranch }: {
  chatId: string; cursor: number | undefined; onBranch?: () => void;
}) {
  const { bridge: { bbCapability: call } } = useServices();
  const anchor = useRef<HTMLButtonElement>(null);
  const ready = useRef(false);
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState(false);
  const [usage, setUsage] = useState<BbUsage | null>();
  useEffect(() => {
    if (!call) { return; }
    let live = true;
    const timer = window.setTimeout(() => {
      ready.current = true;
      void call({ op: 'usage.get', chatId }).then((result) => {
        if (live) { setUsage(result.kind === 'usage' ? result.usage : null); }
      }).catch(() => { if (live) { setUsage(null); } });
    }, open || !ready.current ? 0 : 250);
    return () => { live = false; window.clearTimeout(timer); };
  }, [call, chatId, cursor, open]);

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
  // The bridge reports a single context total, without per-source attribution.
  const track = (className: string) => <span className={className} aria-hidden="true">
    <i data-k="chat" style={{ width: (total ? Math.min(used / total * 100, 100) : 0).toFixed(2) + '%' }} />
  </span>;
  return <>
    <button ref={anchor} type="button" className="cx-edge" data-level={level} aria-haspopup="dialog" aria-expanded={open}
      aria-label={pct === null ? 'Context usage' : 'Context ' + pct + '% full'} onClick={() => open ? close() : setOpen(true)}>
      {track("cx-edge__t")}
    </button>
    <Popover open={open} onClose={close} anchorRef={anchor} placement="top-end" width={364}
      label="Context" >
      <div className="us cx-pop" data-style="edge" data-level={level}>
      <div className="cx-pop__h"><b>Context</b><span>{status}</span></div>
      {pct !== null ? <>
        <div className="cx-big" role="img" aria-label={status}>{track('cx-big__t')}
          <span className="cx-big__s"><span>0</span><span>{count(total)} tokens</span></span>
        </div>
        <ul className="cx-legend">
          <li data-k="chat"><i /><span>This chat</span><b>{count(used)}</b></li>
          <li data-k="free"><i /><span>Free</span><b>{count(free)}</b></li>
        </ul>
        {pct >= 80 && onBranch && <p>A branch starts fresh and keeps this chat.{' '}
          <Button size="sm" onClick={() => { close(); onBranch(); }}>Branch</Button></p>}
      </> : <p>{usage === undefined ? 'Reading usage…' : 'Context usage is not reported by this agent.'}</p>}
      {(usage?.total || usage?.last) && <>
        <Button size="sm" variant="quiet" aria-expanded={details} onClick={() => setDetails(!details)}>
          {details ? 'Hide details' : 'Details'}
        </Button>
        {details && <>
          <table><thead><tr><th>Tokens</th><th>This chat</th><th>Last answer</th></tr></thead>
            <tbody>{tokenRows.map(([key, label]) => noCache && (key === 'cacheReadInput' || key === 'cacheWriteInput')
              ? null : <tr key={key}><th scope="row">{label}</th><td>{count(usage.total?.[key])}</td>
                <td>{count(usage.last?.[key])}</td></tr>)}</tbody>
          </table>
          {noCache && <p>Cache reads and writes are not reported by this agent.</p>}
        </>}
      </>}
      </div>
    </Popover>
  </>;
}

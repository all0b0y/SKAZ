import { useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { Icon } from '../core';
import { materialLabel } from './data';
import { ReaderActions } from './Reader';
import { Freshness } from './ReadingNotices';
import type { ViewerProps } from './Reader';

type Panel = [string, string, number?];
type Props = Pick<ViewerProps, 'material' | 'back'> & {
  kind: 'slides' | 'image' | 'video'; tools: ReactNode; children: ReactNode; tabs: Array<Panel>;
  tab: string; select: (next: string) => void; pane: ReactNode; fill?: boolean; playing?: boolean;
  side?: boolean; setSide?: (open: boolean) => void;
  rootRef?: Ref<HTMLDivElement>;
};

export function MediaShell({ material: m, back, kind, tools, children, tabs, tab, select, pane, fill, playing, side:show, setSide:update, rootRef }: Props) {
  const [visible, setVisible] = useState(true);
  const side = show ?? visible;
  const setSide = update ?? setVisible;
  const size = m.origin?.size_bytes;
  return <div ref={rootRef} className="pg rdr-pg r50 m52" data-id={m.id} data-kind={kind} data-fill={fill || undefined} data-playing={playing || undefined} data-noside={!side || undefined}>
    <div className="rdr m52__in">
      <div className="r50p__tb m52__tb" role="toolbar" aria-label={kind === 'video' ? 'Player tools' : 'Viewer tools'}>
        <button type="button" className="r50-ib" onClick={back} aria-label="All materials"><Icon name="arrow-left" /></button>
        <div className="m52__t"><b>{m.title}</b><span>{[m.origin?.format?.toUpperCase() || materialLabel[m.kind], size ? size >= 1_048_576 ? (size / 1_048_576).toFixed(1) + ' MB' : Math.ceil(size / 1024) + ' KB' : null].filter(Boolean).join(' · ')}</span></div>
        {tools}<span className="sp" /><ReaderActions material={m} />
        <button type="button" className="r50-ib" aria-pressed={side} aria-label="Side panel" onClick={() => setSide(!side)}><Icon name="panel-right" /></button>
      </div>
      {!fill && m.kind === 'video_link' && <Freshness id={m.id} />}
      {children}
      <aside className="m52__side" aria-label={tabs.map(([,label]) => label).join(', ')} aria-hidden={!side || fill}>
        {side && !fill && <>
          <div className="r50-tabs" role="tablist">{tabs.map(([v,label,count]) =>
            <button type="button" key={v} role="tab" onClick={() => select(v)} aria-selected={tab === v}>
              {label}{typeof count === 'number' && <> <span className="n tnum" data-n={v}>{count || ''}</span></>}
            </button>)}</div>
          <div key={tab} className="m52__pane" data-v={tab} role="tabpanel">{pane}</div>
        </>}
      </aside>
    </div>
  </div>;
}

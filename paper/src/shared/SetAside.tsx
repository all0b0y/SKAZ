import { useState } from 'react';
import type { PropsWithChildren } from 'react';
import { Icon, report } from '../core';
import './setAside.css';

export function SetAside({ label, count, hint, children }: PropsWithChildren<{
  label: string; count: number; hint: string;
}>) {
  if (!count) {return null;}
  return <details className="x-aside"><summary><Icon name="chevron-down"/>{label} <small>{count}</small></summary>
    <p className="t-meta">{hint}</p><ul className="x-trace">{children}</ul></details>;
}

export function Trace({ work, restore, children }: PropsWithChildren<{
  work?: string; restore: () => Promise<void>;
}>) {
  const [busy, wait] = useState(false);
  return <li data-work={work}><div>{children}</div>
    <button type="button" className="btn ghost sm" data-act="x-return" disabled={busy}
      onClick={() => { wait(true); void restore().catch(report).finally(() => wait(false)); }}>Bring back</button></li>;
}

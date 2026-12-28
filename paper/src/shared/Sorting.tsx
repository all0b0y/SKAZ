import type { PropsWithChildren, ReactNode } from 'react';
import { Icon } from '../core';
import { AnimalLoader } from './AnimalLoader';
import './sorting.css';

export function SortOffer({ label, title, hint, action, sort }: {
  label: string; title: string; hint: string; action: string; sort: () => void;
}) {
  return <section className="x-offer" aria-label={label}><Icon name="list-checks"/>
    <div><b>{title}</b><small>{hint}</small></div>
    <button type="button" className="btn line sm" data-act="x-sort" onClick={sort}>{action}</button></section>;
}

export function SortHeader({ title, close }: { title: string; close: () => void }) {
  return <header className="tp-h"><span className="x-lbl">{title}</span><span className="sp"/>
    <button type="button" className="ib sm" aria-label="Close sorting" data-tip="Close" data-tip-pos="below" onClick={close}><Icon name="x"/></button></header>;
}

export function SortItem({ work, title, open, by, reason, choice, children }: PropsWithChildren<{
  work?: string; title: string; open: () => void; by: ReactNode; reason?: string | null; choice: string;
}>) {
  return <li data-work={work} data-choice={choice}>
    <button type="button" className="t" onClick={open}>{title}</button>
    <span className="t-meta">{by}</span>
    {reason && <p>{reason}</p>}
    {children}
  </li>;
}

export function SortFooter({ hint, busy, disabled, what, sort }: {
  hint: string; busy: boolean; disabled?: boolean; what: string; sort: () => Promise<void>;
}) {
  return <footer className="x-sort__f"><small>{hint}</small>
    <button type="button" className="btn fill" data-act="x-sort-go" disabled={busy || disabled || !what} onClick={() => void sort()}>
      {busy && <AnimalLoader size="icon"/>}{what ? what.slice(0, 1).toUpperCase() + what.slice(1) : 'Nothing is marked'}
    </button></footer>;
}

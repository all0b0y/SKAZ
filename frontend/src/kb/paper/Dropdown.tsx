import { useLayoutEffect, useRef, useState } from 'react';
import { Popover } from '../ui/Popover';
import { useReducedMotion } from '../ui/motionLevel';
import { PaperIcon } from './Icon';

export function Dropdown({ label, value, options, onChange, disabled }: {
  label: string; value: string; options: Array<{ value: string; label: string; note?: string; disabled?: boolean }>;
  onChange: (value: string) => void; disabled?: boolean;
}) {
  const [open, show] = useState(false);
  const [filter, search] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const type = useRef('');
  const timer = useRef<number>();
  const reduced = useReducedMotion();
  const current = options.find((o) => o.value === value);
  const rows = options.filter((o) => [o.label, o.note].join(' ').toLowerCase().includes(filter.trim().toLowerCase()));
  useLayoutEffect(() => {
    if (!open) { return; }
    const active = list.current?.querySelector<HTMLButtonElement>('[aria-selected=true]');
    active?.scrollIntoView?.({ block: 'nearest' });
    if (!reduced) {
      Array.from(list.current?.querySelectorAll('button') ?? []).slice(0, 14).forEach((el, i) => el.animate?.(
        [{ opacity: 0, transform: 'translateY(4px)', filter: 'blur(2px)' }, { opacity: 1, transform: 'none', filter: 'none' }],
        { duration: 380, delay: i * 18, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' }));
    }
    return () => { type.current = ''; clearTimeout(timer.current); };
  }, [open, reduced]);
  const close = () => { show(false); search(''); };
  return <>
    <button ref={button} className="dd50" type="button" aria-label={label} aria-haspopup="listbox" aria-expanded={open}
      disabled={disabled} onClick={() => open ? close() : show(true)}>
      <span className="dd50__v">{current?.label ?? 'Choose'}</span>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5" /></svg>
    </button>
    <Popover open={open} onClose={close} anchorRef={button} label={label} className="dd50w" scope="window"
      placement="bottom-end" onKeyDown={(e) => {
        const items = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? []);
        const i = items.findIndex((el) => el === document.activeElement);
        let next: number;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { next = i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1); }
        else if (e.key === 'Home' || e.key === 'End') { next = e.key === 'Home' ? 0 : items.length - 1; }
        else if (e.key === 'Enter' && i < 0) { e.preventDefault(); items[0]?.click(); return; }
        else if (e.key.length === 1 && i >= 0 && !e.metaKey && !e.ctrlKey && e.key !== ' ') {
          clearTimeout(timer.current);
          type.current += e.key.toLowerCase();
          timer.current = window.setTimeout(() => { type.current = ''; }, 600);
          next = items.findIndex((el) => el.textContent?.toLowerCase().startsWith(type.current));
          if (next < 0) { return; }
        } else { return; }
        e.preventDefault();
        items[(next + items.length) % items.length]?.focus();
      }}>
      <div className="dd50__in" role="listbox" aria-label={label}>
        {options.length > 8 && <label className="dd50__q"><PaperIcon name="search" /><input placeholder="Search"
          aria-label={'Search ' + label} autoComplete="off" value={filter} onChange={(e) => search(e.target.value)} /></label>}
        <div className="dd50__list" ref={list}>
          {rows.map((o) => <button key={o.value} className="dd50__o" type="button" role="option" disabled={o.disabled}
            aria-selected={o.value === value} onClick={() => {
              clearTimeout(timer.current);
              timer.current = window.setTimeout(() => { close(); button.current?.focus(); }, reduced ? 0 : 140);
              onChange(o.value);
            }}>
            <span className="dd50__ck" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" /></svg></span>
            <span className="t"><b>{o.label}</b>{o.note && <small>{o.note}</small>}</span>
          </button>)}
          {!rows.length && <p className="dd50__none">Nothing matches «{filter}»</p>}
        </div>
      </div>
    </Popover>
  </>;
}

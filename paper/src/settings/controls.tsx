import { isPageHidden } from '../shared/visibility';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { Icon, Popover, report } from '../core';
import { focusRow, listHTML } from './dropdown';
import { WIDE } from './paperObjects';
import { rows } from './catalog';
import type { Tab } from './catalog';

export function elementTarget(target: EventTarget | null): target is Element {
  return !!target && 'closest' in target && typeof target.closest === 'function';
}

export function cssVars(style: CSSProperties & Record<`--${string}`,string|number>): CSSProperties {
  return style;
}

export function useJob() {
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  function run<T>(action: () => Promise<T>) {
    if (lock.current) {return;}
    lock.current = true;
    setBusy(true);
    // Inline validation can throw before an operation returns its promise.
    void Promise.resolve().then(action).catch(report).finally(() => {
      lock.current = false;
      setBusy(false);
    });
  }
  return { busy, run };
}

// Pause live operations when the sheet is hidden. Inactive controls never schedule work.
export function useProgress(active: boolean, update: () => void, delay = 1500) {
  const callback = useRef(update);
  useEffect(() => { callback.current = update; }, [update]);
  useEffect(() => {
    if (!active) {return;}
    let timer: number | undefined;
    function resume() {
      window.clearTimeout(timer);
      if (!isPageHidden()) {timer = window.setTimeout(() => { callback.current(); resume(); }, delay);}
    }
    resume();
    document.addEventListener('paper-visibility', resume);
    return () => { window.clearTimeout(timer); document.removeEventListener('paper-visibility', resume); };
  }, [active, delay]);
}

export function Failure({ error, reload }: {error: Error | null; reload: () => void}) {
  if (!error) {return null;}
  return <p role="alert" className="s51-sub">{error.message} <button type="button" className="s51-link" onClick={reload}>Try again</button></p>;
}

export function Row({ id, label, hint, wide, paused, children }: {
  id?: string; label: string; hint?: string; wide?: boolean; paused?: boolean; children?: ReactNode;
}) {
  return <div data-row={id} className={'set-row' + (wide ? ' is-wide' : '') + (paused ? ' is-paused' : '')}>
    <div className="set-row__l"><b>{label}</b>{hint && <small>{hint}</small>}</div>
    {children !== null && children !== undefined && <div className="set-row__c">{children}</div>}
  </div>;
}

export function Sheet({ tab, controls, paused }: { tab: Tab; controls: Record<string, ReactNode>; paused?: boolean }) {
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    if (row.section !== tab || !(row.id in controls)) {continue;}
    if (!groups.has(row.group)) {groups.set(row.group, []);}
    groups.get(row.group)?.push(row);
  }
  return <>{Array.from(groups, ([group, list]) => <section key={group} className="set-g">
    {group && <h3 className="set-grp">{group}</h3>}
    <div className="set-list">{list.map(r => <Row key={r.id} {...r} wide={WIDE.has(r.id)}
      paused={paused && r.id !== 'search-beta'}>{controls[r.id]}</Row>)}</div>
  </section>)}</>;
}

export function FolderPath({path,tour}: {path:string; tour?:boolean}) {
  const max = tour ? 24 : 44;
  const separator = path.includes('\\') ? '\\' : '/';
  const suffix = path.split(separator).slice(-2).join(separator);
  const label = path.length > max ? '…' + separator + suffix : path;
  return <span className="set-path" title={path} aria-label={path}
    style={{maxWidth:tour ? 'min(182px, 20vw)':'min(352px, 32vw)',overflowWrap:'anywhere'}}>
    <Icon name="folder"/>{label}
  </span>;
}

export function State({ children, tone }: { children: ReactNode; tone?: string }) {
  return <span className="set-state" data-tone={tone}><i/>{children}</span>;
}

export function Switch({ label, value, onChange, disabled, small }: {
  label: string; value?: boolean; onChange: (value: boolean) => void; disabled?: boolean; small?: boolean;
}) {
  return <button type="button" className={'switch' + (small ? ' sm' : '')} role="switch" aria-label={label}
    aria-checked={!!value} disabled={disabled || value === undefined} onClick={() => onChange(!value)} />;
}

export function Seg<T extends string>({ label, value, items, onChange, disabled }: {
  label: string; value?: string; items: ReadonlyArray<readonly [T, string, string?]>;
  onChange: (value: T) => void; disabled?: boolean;
}) {
  return <div className="seg set-seg" role="radiogroup" aria-label={label}>
    {items.map(([v, name, reason]) => <button key={v} type="button" role="radio" data-v={v} title={reason}
      disabled={disabled || !!reason} aria-checked={value === v} onClick={() => onChange(v)}>{name}</button>)}
  </div>;
}

export type Choice = readonly [value: string, label: string, sub?: string, disabled?: boolean];
export type Group = readonly [name: string, items: ReadonlyArray<Choice>];

export function Dropdown({ label, value, placeholder, items, groups, onChange, disabled }: {
  label: string; value?: string; placeholder?: string; items?: ReadonlyArray<Choice>; groups?: ReadonlyArray<Group>;
  onChange: (value: string) => void; disabled?: boolean;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(60);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: '', last: 0 });
  const all = groups ?? [['', items ?? []] as const];
  const options = items ?? all.flatMap(([, opts]) => opts);
  const search = options.length > 8;
  const current = options.find(([v]) => value === v);
  useEffect(() => {
    if (!anchor) {return;}
    const active = list.current?.querySelector<HTMLButtonElement>('.dd50__o[aria-selected="true"]');
    if (!list.current) {return;}
    const enabled = Array.from(list.current.querySelectorAll<HTMLButtonElement>('.dd50__o:enabled'));
    if (!search) {focusRow(list.current, active ? Math.max(0, enabled.indexOf(active)) : 0);}
    active?.scrollIntoView({ block: 'center' });
  }, [anchor, search]);
  function close() { setAnchor(null); setFilter(''); setLimit(60); typed.current = {text:'',last:0}; }
  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.dd50__o:enabled')];
    const focused = document.activeElement?.closest<HTMLButtonElement>('button');
    const index = focused ? buttons.indexOf(focused) : -1;
    const typing = elementTarget(e.target) && e.target.tagName === 'INPUT';
    let next: number;
    if (e.key === 'ArrowDown') {next = (index + 1) % buttons.length;}
    else if (e.key === 'ArrowUp') {next = index < 0 ? 0 : (index + buttons.length - 1) % buttons.length;}
    else if (e.key === 'Home') {next = 0;}
    else if (e.key === 'End') {next = buttons.length - 1;}
    else if (e.key === 'Enter' && typing) { buttons[0]?.click(); e.preventDefault(); return; }
    else if (e.key.length === 1 && e.key !== ' ' && !typing && !e.ctrlKey && !e.metaKey) {
      const now = performance.now();
      const text = (now - typed.current.last < 600 ? typed.current.text : '') + e.key.toLowerCase();
      typed.current = { text, last: now };
      next = buttons.findIndex(b => b.textContent?.trim().toLowerCase().startsWith(text));
    } else {return;}
    e.stopPropagation();
    e.preventDefault();
    if (next >= 0) {focusRow(e.currentTarget,next);}
  }
  const view = anchor && listHTML({groups: all, cur: value, limit},filter);
  return <>
    <button className="dd50" type="button" aria-haspopup="listbox" aria-label={label} aria-expanded={!!anchor}
      disabled={disabled} onClick={e => anchor ? close() : setAnchor(e.currentTarget)}>
      <span className="dd50__v">{current?.[1] || placeholder || 'Choose'}</span>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>
    </button>
    {anchor && view && <Popover className="dd50w" anchor={anchor} align="end" onClose={close}>
      <div className="dd50__in" role="listbox" aria-label={label} onKeyDown={navigate} style={{ minWidth: Math.max(220, anchor.offsetWidth) }}>
        {search && <label className="dd50__q"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg>
          <input autoFocus autoComplete="off" placeholder="Search" aria-label={'Search ' + label} value={filter}
            onChange={e => { setFilter(e.target.value); setLimit(60); if (list.current) {list.current.scrollTop = 0;} }} /></label>}
        <div className="dd50__list" ref={list} onScroll={e => {
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 120 && view.more) {setLimit(limit + 60);}
        }} onClick={e => {
          if (!elementTarget(e.target)) {return;}
          const item = e.target.closest<HTMLButtonElement>('button.dd50__o');
          const selected = item?.dataset.v;
          if (selected === undefined || item?.disabled || !options.some(([v,,,off]) => v === selected && !off)) {return;}
          close();
          onChange(selected);
          anchor.focus();
        }} dangerouslySetInnerHTML={{__html:view.html}} />
      </div>
    </Popover>}
  </>;
}

export function Chips({ values, placeholder, onChange, label = v => v, disabled }: {
  values: Array<string>; placeholder: string; onChange: (next: Array<string>) => Promise<void>; label?: (value: string) => string; disabled?: boolean;
}) {
  const [text, setText] = useState('');
  const { busy, run } = useJob();
  return <div className="set-chips">
    {values.map((v, i) => <span className="set-chip" key={v}>{label(v)}
      <button type="button" disabled={busy || disabled} aria-label={'Remove ' + label(v)} onClick={() => run(() => onChange(values.filter((_, n) => n !== i)))}><Icon name="x"/></button>
    </span>)}
    <label className="set-chip-add"><Icon name="plus"/><input value={text} readOnly={busy || disabled} placeholder={placeholder} aria-label={placeholder}
      onChange={e => setText(e.target.value)} onKeyDown={e => {
        if (e.key !== 'Enter' || !text.trim() || e.nativeEvent.isComposing || disabled) {return;}
        e.preventDefault();
        run(async () => { await onChange([...values, text.trim()]); setText(''); });
      }}/></label>
  </div>;
}

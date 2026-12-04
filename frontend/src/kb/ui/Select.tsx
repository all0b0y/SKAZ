import { forwardRef, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef, KeyboardEvent } from 'react';
import { Icon } from './Icon';
import type { PopoverProps } from './Popover';
import { Popover } from './Popover';

export const searchableOptions = (count: number) => count > 8;

/** Shared chrome for simple choices and the model catalog with its provider and favorite actions. */
export const SelectTrigger = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'>>(function SelectTrigger(
  { className = '', children, ...props }, ref,
) {
  return <button {...props} type="button" ref={ref} className={'kb-choice ' + className}>
    {children}<Icon name="chevronDown" size={12} />
  </button>;
});

export function SelectMenu({ keyboard, className = '', ...props }: PopoverProps & { keyboard: boolean }) {
  return <Popover {...props} glide={false} selectMotion={keyboard ? 'instant' : 'pointer'} className={'kb-choice-menu ' + className} />;
}

export interface SelectOption {
  value: string;
  label: string;
  group?: string;
  note?: string;
  disabled?: boolean;
  action?: boolean;
}
interface SelectProps {
  label: string;
  value: string;
  onValue: (value: string) => void;
  options: ReadonlyArray<SelectOption>;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  'aria-labelledby'?: string;
}

/** The trigger owns focus in short lists. In long lists the editable combobox owns it. */
export function Select({ label, value, options, onValue, disabled, placeholder, className = '', id, 'aria-labelledby': labelledBy }: SelectProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(-1);
  const [recent, setRecent] = useState<Array<string>>([]);
  const selected = options.find(o => o.value === value);
  const long = searchableOptions(options.length);
  const needle = query.trim().toLocaleLowerCase();
  const matches = options.filter(o => !needle || o.label.toLocaleLowerCase().includes(needle) || o.group?.toLocaleLowerCase().includes(needle));
  const recentRows = long && !needle ? recent.flatMap(v => matches.filter(o => o.value === v && !o.disabled)) : [];
  const rows = [...recentRows, ...matches];
  const groups: Array<{ name?: string; start: number; options: Array<SelectOption> }> = [];
  rows.forEach((option, i) => {
    const name = i < recentRows.length ? 'Recent' : option.group;
    const last = groups.at(-1);
    if (last && last.name === name) { last.options.push(option); }
    else { groups.push({ name, start: i, options: [option] }); }
  });
  const enabled = rows.flatMap((o, i) => o.disabled ? [] : [i]);
  const selectedIndex = rows.findIndex(o => o.value === value);
  const current = enabled.includes(active) ? active : enabled[0] ?? -1;
  const optionId = (i: number) => listId + '-opt-' + i;
  const activeId = open && current >= 0 ? optionId(current) : undefined;

  useLayoutEffect(() => {
    if (open && long) { input.current?.focus({ preventScroll: true }); }
  }, [long, open]);
  useLayoutEffect(() => {
    if (activeId && keyboard) { document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' }); }
  }, [activeId, keyboard]);

  function show(byKey: boolean, text = '') {
    setQuery(text);
    setActive(text ? -1 : rows.findIndex(o => o.value === value));
    setKeyboard(byKey);
    setOpen(true);
  }
  function close(focus: boolean) {
    setOpen(false);
    if (focus) { trigger.current?.focus({ preventScroll: true }); }
  }
  function pick(option: SelectOption) {
    if (option.disabled) { return; }
    if (long && !option.action) { setRecent(old => [option.value, ...old.filter(v => v !== option.value)].slice(0, 3)); }
    close(true);
    onValue(option.value);
  }
  function keys(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) { e.stopPropagation(); return; }
    if (e.metaKey || e.ctrlKey || e.altKey) { return; }
    if (!open) {
      if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); show(true); }
      else if (long && e.key.length === 1) { e.preventDefault(); show(true, e.key); }
      return;
    }
    setKeyboard(true);
    if (e.key === 'Tab') { close(true); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); return; }
    if (e.key === 'Enter' || (!long && e.key === ' ')) {
      e.preventDefault(); e.stopPropagation();
      const option = rows[current];
      if (option) { pick(option); }
      return;
    }
    if (!enabled.length) { return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) { return; }
    if (long && (e.key === 'Home' || e.key === 'End') && query) { return; }
    e.preventDefault(); e.stopPropagation();
    const i = enabled.indexOf(current);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? enabled.length - 1
      : (i + (e.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length;
    setActive(enabled[next] ?? -1);
  }

  return <>
    <SelectTrigger ref={trigger} id={id} role={open && long ? undefined : 'combobox'} aria-label={label}
      aria-labelledby={labelledBy} aria-haspopup="listbox" aria-controls={open ? listId : undefined} aria-expanded={open}
      aria-activedescendant={long ? undefined : activeId} disabled={disabled} className={className}
      onKeyDown={keys} onClick={e => { if (open) { close(true); } else { show(e.detail === 0); } }}>
      <span>{selected?.label ?? value}</span>
    </SelectTrigger>
    <SelectMenu open={open && !disabled} onClose={() => close(false)} anchorRef={trigger} label={label}
      role="presentation" autoFocus={false} keyboard={keyboard}
      placement="bottom-end" scope="window">
      <div onMouseDown={e => e.stopPropagation()} onKeyDown={keys}>
        {long && <div className="kb-choice-menu__search"><Icon name="search" size={14} />
          <input ref={input} role="combobox" autoComplete="off" aria-autocomplete="list" aria-expanded="true"
            aria-label={'Search ' + label} placeholder={placeholder ?? 'Search ' + label.toLocaleLowerCase()} aria-controls={listId}
            aria-activedescendant={activeId} value={query} onChange={e => { setQuery(e.target.value); setActive(-1); }} />
        </div>}
        <div className="kb-menu__list" role="listbox" aria-label={label} id={listId}>
          {groups.map(group =>
            <div className="kb-menu__list" key={group.start} role={group.name ? 'group' : undefined} aria-label={group.name}>
              {group.name && <div className="kb-choice-menu__group" aria-hidden="true">{group.name}</div>}
              {group.options.map((o, offset) =>
                <div key={optionId(group.start + offset)} role="option" id={optionId(group.start + offset)} aria-label={o.label} aria-selected={group.start + offset === selectedIndex}
                  aria-disabled={o.disabled || undefined} className="kb-menu__item kb-choice-menu__option"
                  data-active={(keyboard && current === group.start + offset) || undefined} onPointerMove={() => { if (!o.disabled) { setKeyboard(false); setActive(group.start + offset); } }}
                  onMouseDown={e => e.preventDefault()} onClick={e => { e.stopPropagation(); pick(o); }}>
                  <span className="kb-menu__label">{o.label}</span>{o.note && <span className="kb-menu__note">{o.note}</span>}{o.value === value && <Icon name="check" size={14} />}
                </div>)}
            </div>)}
        </div>
        {!rows.length && <div className="kb-choice-menu__empty" role="status">No match. Try another name</div>}
      </div>
    </SelectMenu>
  </>;
}

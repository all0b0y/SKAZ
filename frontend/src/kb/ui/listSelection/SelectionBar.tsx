import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSelectionHeader } from './SelectionHeader';
import { SelectionFeedback } from './SelectionFeedback';
import { AnimatePresence, m } from 'motion/react';
import { Icon } from '../Icon';
import type { IconName } from '../Icon';
import { Menu, Popover } from '../Popover';

import { EXIT, SPRING_SMALL } from '../motion';
import type { RefObject } from 'react';
import type { ListSelection } from './useListSelection';

const hintUsesByKey = new Map<string, number>();

/**
 * The row's circle. Visual only (`aria-hidden`): the row itself carries `aria-selected`, and Space
 * toggles it from the keyboard. Checked shows a tick, not just a colour; a row that can't be
 * selected gets a dashed box with the reason as its title. The slot takes no room until the list
 * is selecting (F7-a); then it opens on every row of that list (styles/selection.css).
 */
export function SelectionCheckbox({ checked, reason = null, label }: { checked: boolean; reason?: string | null; label?: string }) {
  return (
    <span className="kb-selslot" data-sel-box="" aria-hidden="true" title={reason ?? label ?? (checked ? 'Deselect' : 'Select')}>
      <span className={`kb-selbox${checked ? ' is-on' : ''}${reason ? ' is-off-limits' : ''}`}>
        {checked && <Icon name="check" size={12} />}
      </span>
    </span>
  );
}

/** "Select all" in a table header: a real checkbox for assistive tech. */
export function SelectAllBox({ state, onChange }: { state: 'none' | 'some' | 'all'; onChange: (all: boolean) => void }) {
  return (
    <button type="button" role="checkbox" data-sel-keep="" aria-checked={state === 'all' ? true : state === 'some' ? 'mixed' : false}
      aria-label="Select all" className={`kb-selbox kb-selbox--all${state !== 'none' ? ' is-on' : ''}`}
      onClick={(e) => { e.stopPropagation(); onChange(state !== 'all'); }}>
      {state === 'all' && <Icon name="check" size={12} />}
      {state === 'some' && <span className="kb-selbox__dash" aria-hidden="true" />}
    </button>
  );
}

export interface SelectionAction {
  id: string;
  label: string;
  icon: IconName;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Muted note after the action (why it is off, a count…). */
  note?: string;
  onSelect: () => void;
}

export interface SelectionSet {
  id: string;
  label: string;

  ids: ReadonlyArray<string>;
}

/** A single entry for selection, with all batch actions grouped under one menu. */
export function SelectionBar({ count, selection, entry = true, sets = [], hintKey, variant = 'full', actions, more = [], onClear }: {
  selection?: ListSelection;
  /** Show the explicit selection entry for this list. */
  entry?: boolean;
  sets?: ReadonlyArray<SelectionSet>;
  /** Shared app-session hint budget; standalone examples keep their own budget. */
  hintKey?: string;
  count: number;
  variant?: 'full' | 'compact';
  actions: ReadonlyArray<SelectionAction>;
  more?: ReadonlyArray<SelectionAction>;
  onClear: () => void;
}) {
  const moreBtn = useRef<HTMLButtonElement | null>(null);
  const selectBtn = useRef<HTMLButtonElement | null>(null);
  const restoreEntry = useRef(false);
  const [menu, setMenu] = useState(false);
  const header = useSelectionHeader();
  const owner = useId();
  const active = count > 0 || Boolean(selection?.selecting);
  const finish = () => { restoreEntry.current = true; setMenu(false); onClear(); };
  useLayoutEffect(() => {
    if (!active && restoreEntry.current) {
      restoreEntry.current = false;
      selectBtn.current?.focus({ preventScroll: true });
    }
    if (!active && menu) { setMenu(false); }
  }, [active, menu]);
  const wasActive = useRef(false);
  const localHintUses = useRef(0);
  const [hintUse, setHintUse] = useState(0);
  useLayoutEffect(() => {
    if (active && !wasActive.current) {
      const uses = (hintKey ? hintUsesByKey.get(hintKey) ?? 0 : localHintUses.current) + 1;
      if (hintKey) {
        hintUsesByKey.set(hintKey, Math.min(4, uses));
      }
      else {
        localHintUses.current = Math.min(4, uses);
      }
      setHintUse(uses <= 3 ? uses : 0);
    }
    wasActive.current = active;
  }, [active, hintKey]);
  const register = header?.setActive;
  useLayoutEffect(() => {
    register?.(owner, active);
    return () => register?.(owner, false);
  }, [register, owner, active]);
  const available = new Set(selection?.available ?? []);
  const allSelected = count > 0 && count === available.size;
  const menuActions = [...actions, ...more].map((action) => ({ ...action, note: action.note ?? action.shortcut }));
  const setsInMenu = sets.filter((set) => set.id !== 'all').map((set) => {
    const ids = [...new Set(set.ids)].filter((id) => available.has(id));
    const all = ids.length > 0 && ids.every((id) => selection?.selected.has(id));
    return { id: `selection-set-${set.id}`, label: `${all ? 'Deselect' : 'Select'}: ${set.label}`,
      note: String(ids.length), disabled: ids.length === 0, onSelect: () => selection?.toggleSet(ids) };
  });
  const controls = (
    <div className="kb-selection-controls" data-active={active ? 'true' : undefined} data-sel-keep="">
      {selection && entry && !active && (
        <div className="kb-selection-entry" data-sel-keep="">
          <button ref={selectBtn} type="button" disabled={available.size === 0}
            onClick={() => selection.choose()}>Select</button>
        </div>
      )}
    <div className="kb-selection-barhost" aria-hidden={!active || undefined} {...(active ? {} : { inert: '' })}>
    <AnimatePresence>
      {active && (
        <m.div key="bar" ref={selection?.controlsRef} role="toolbar" aria-label={count ? `${count} selected` : 'Selection actions'}
          aria-describedby={hintUse ? `${owner}-hint` : undefined} data-sel-bar=""
          onKeyDown={(event) => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); finish(); } }}
          className={`kb-selbar kb-selbar--${variant}`}
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0, transition: SPRING_SMALL }} exit={{ opacity: 0, transition: EXIT }}>
          <b className="kb-selbar__count" aria-live="polite">{count > 0 ? `${count} selected` : ''}</b>
          {selection && <button type="button" className="kb-selbar__btn" disabled={available.size === 0}
            onClick={allSelected ? selection.deselectAll : selection.selectAll}>{allSelected ? 'Deselect all' : 'Select all'}</button>}
          {count > 0 && menuActions.length > 0 && (
            <>
              <button ref={moreBtn} type="button" className="kb-selbar__btn" data-sel-actions="" aria-haspopup="menu"
                aria-expanded={menu} onClick={() => setMenu((v) => !v)}>Actions<Icon name="chevronDown" size={12} /></button>
              <Menu open={menu} onClose={() => setMenu(false)} anchorRef={moreBtn} label="Actions" placement="bottom-end"
                items={[...menuActions, ...setsInMenu]} />
            </>
          )}
          <button type="button" className="kb-selbar__btn" aria-keyshortcuts="Escape" onClick={finish}>Done</button>
          {hintUse > 0 && <span id={`${owner}-hint`} className="kb-visually-hidden">
            <kbd aria-label="Shift">⇧</kbd> range · <kbd aria-label="Command">⌘</kbd> add · <kbd>Esc</kbd> done
          </span>}
        </m.div>
      )}
    </AnimatePresence>
    </div>
    </div>
  );
  return <>
    <SelectionFeedback feedback={selection?.feedback ?? null} />
    {(entry || active) && (header ? (header.host ? createPortal(controls, header.host) : null) : controls)}
  </>;
}


const SHORTCUTS: ReadonlyArray<{ text: string; keys: Array<string>; needs?: 'move' | 'attach' | 'delete' | 'export' }> = [
  { text: 'Move focus', keys: ['↑', '↓'] },
  { text: 'Extend selection', keys: ['⇧↑', '⇧↓'] },
  { text: 'Select a range', keys: ['⇧ Click'] },
  { text: 'Add or remove one', keys: ['⌘ Click', 'Space'] },
  { text: 'Select all in this list', keys: ['⌘A'] },
  { text: 'Clear selection', keys: ['Esc'] },
  { text: 'Open the focused item', keys: ['↩'] },
  { text: 'Attach selection to the chat', keys: ['⌘↩'], needs: 'attach' },
  { text: 'Move to…', keys: ['⌘⇧M'], needs: 'move' },
  { text: 'Export .md', keys: ['⌘⇧E'], needs: 'export' },
  { text: 'Delete… (asks first)', keys: ['⌘⌫'], needs: 'delete' },
  { text: 'Show these shortcuts', keys: ['⌘/'] },
];

/** ⌘/ — the keys of the focused list (mockup lib-v2 «Keyboard»). */
export function ShortcutsPopover({ open, onClose, anchorRef, has }: {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  has: { move?: boolean; attach?: boolean; delete?: boolean; export?: boolean };
}) {
  return (
    <Popover open={open} onClose={onClose} anchorRef={anchorRef} label="Keyboard shortcuts" placement="bottom-start" width={330} className="kb-shortcuts">
      <h4 className="kb-shortcuts__head">Selecting with the keyboard <kbd className="kb-kbd">⌘/</kbd></h4>
      <dl className="kb-shortcuts__list">
        {SHORTCUTS.map((s) => s.needs && !has[s.needs] ? null : (
          <div key={s.text} className="kb-shortcuts__row">
            <dt>{s.text}</dt>
            <dd>{s.keys.map((k) => <kbd key={k} className="kb-kbd">{k}</kbd>)}</dd>
          </div>
        ))}
      </dl>
      <p className="kb-shortcuts__note">⌘A over a list — select all in it.</p>
      <p className="kb-shortcuts__note">Other keys work in the focused list. In a text field ⌘A and ⌘⌫ keep their usual meaning.</p>
    </Popover>
  );
}

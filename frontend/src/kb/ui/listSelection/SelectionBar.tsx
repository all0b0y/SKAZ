import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSelectionHeader } from './SelectionHeader';
import { SelectionFeedback } from './SelectionFeedback';
import { AnimatePresence, m } from 'motion/react';
import { Icon } from '../Icon';
import type { IconName } from '../Icon';
import { useMotionLevel, useStillIndicators } from '../motionLevel';
import { Tooltip } from '../Tooltip';
import { ContextMenu } from './ContextMenu';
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
        {checked && <Icon name="check" size={10} />}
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

/** The floating actions belong to their list even when the heading and list scroll separately. */
export function SelectionBar({ count, selection, sets = [], hintKey, variant = 'full', actions, more = [], onClear }: {
  selection?: ListSelection;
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
  const [menu, setMenu] = useState(false);
  const header = useSelectionHeader();
  const owner = useId();
  const active = count > 0;
  const level = useMotionLevel();
  const still = useStillIndicators();
  const instant = still || !!selection?.keyboard;
  const spatial = level === 'full' && !instant;
  const finish = () => {
    setMenu(false);
    selection?.focusRow();
    onClear();
  };
  useLayoutEffect(() => { if (!active) { setMenu(false); } }, [active]);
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
  const available = new Set(selection?.available ?? []);
  const allSelected = count > 0 && count === available.size;
  const setsInMenu = sets.filter((set) => set.id !== 'all').map((set) => {
    const ids = [...new Set(set.ids)].filter((id) => available.has(id));
    const all = ids.length > 0 && ids.every((id) => selection?.selected.has(id));
    return { id: `selection-set-${set.id}`, label: `${all ? 'Deselect' : 'Select'}: ${set.label}`,
      note: String(ids.length), disabled: ids.length === 0, onSelect: () => selection?.toggleSet(ids) };
  });
  const all = selection ? [{
    id: 'selection-all', label: allSelected ? 'Deselect all' : 'Select all',
    onSelect: allSelected ? finish : selection.selectAll,
  }, { id: 'selection-invert', label: 'Invert selection', onSelect: selection.invert }] : [];
  const context = selection?.context;
  const controls = (
    <div className="kb-selection-barhost" aria-hidden={!active || undefined} {...(active ? {} : { inert: '' })}>
      <AnimatePresence custom={instant}>
        {active && <m.div key="bar" ref={selection?.controlsRef} role="toolbar" aria-label="Selection actions"
          data-sel-bar="" data-sel-keep="" aria-describedby={owner + '-count' + (hintUse ? ' ' + owner + '-hint' : '')}
          className={'kb-listbar kb-listbar--' + variant}
          initial={instant ? false : { opacity: 0, y: spatial ? 12 : 0 }}
          animate={{ opacity: 1, y: 0, transition: instant ? { duration: 0 } : spatial ? SPRING_SMALL : { duration: .16 } }}
          exit="leave" variants={{ leave: (immediate: boolean) => ({ opacity: 0, y: 0, transition: immediate ? { duration: 0 } : EXIT }) }}
          onKeyDownCapture={() => selection?.setKeyboard(true)}
          onPointerDownCapture={() => selection?.setKeyboard(false)}
          onKeyDown={e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); finish(); } }}>
          <span id={owner + '-count'} className="kb-listbar__count" aria-live="polite">
            <m.b key={count} initial={instant ? false : { opacity: 0, y: spatial ? 4 : 0 }}
              animate={{ opacity: 1, y: 0 }} transition={{ duration: instant ? 0 : .16 }}>{count}</m.b> selected
          </span>
          {actions.map(action => <Tooltip key={action.id} text={[action.label, action.note ?? action.shortcut].filter(Boolean).join(' · ')} placement="top">
            <button type="button" className={'kb-listbar__btn' + (action.danger ? ' is-danger' : '')}
              aria-label={action.label} aria-disabled={action.disabled || undefined} onClick={() => { if (!action.disabled) { action.onSelect(); } }}>
              <Icon name={action.icon} size={15} />
            </button>
          </Tooltip>)}
          <Tooltip text="More actions" placement="top">
            <button ref={moreBtn} type="button" data-sel-actions="" className="kb-listbar__btn" aria-label="More actions"
              aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(v => !v)}><Icon name="more" size={15} /></button>
          </Tooltip>
          <Menu open={menu} onClose={() => setMenu(false)} anchorRef={moreBtn} label="Actions" placement="top-end"
            items={[...more.map(a => ({ ...a, note: a.note ?? a.shortcut })), ...all, ...setsInMenu]} />
          <Tooltip text="Done" placement="top"><button type="button" className="kb-listbar__btn" aria-label="Done"
            aria-keyshortcuts="Escape" onClick={finish}><Icon name="close" size={14} /></button></Tooltip>
          {hintUse > 0 && <span id={owner + '-hint'} className="kb-visually-hidden">
            <kbd aria-label="Shift">⇧</kbd> range · <kbd aria-label="Command">⌘</kbd> add · <kbd>Esc</kbd> done
          </span>}
        </m.div>}
      </AnimatePresence>
    </div>
  );
  return <>
    <SelectionFeedback feedback={selection?.feedback ?? null} />
    {header?.host ? createPortal(controls, header.host) : controls}
    {selection && context && <ContextMenu at={context.at} onClose={selection.closeContext} label="List actions"
      items={[{ id: 'select', label: 'Select', icon: 'check', onSelect: () => selection.choose(selection.selected.has(context.id) ? selection.ordered : [context.id]) }]} />}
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
  { text: 'Delete (Undo available)', keys: ['⌘⌫'], needs: 'delete' },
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

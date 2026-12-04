import { useState } from 'react';
import { createPortal } from 'react-dom';
import { describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MotionProvider } from '../motion';
import { SelectionBar, SelectionCheckbox, ShortcutsPopover, useListSelection } from './index';
import type { ListSelectionOptions } from './index';
import { ITEMS_MIME, readDragItems, startItemsDrag, endItemsDrag, currentDrag, markItemsDropped } from './dnd';
import { Toast } from '../Toast';

const ROWS = [
  { id: 'a', title: 'Alpha' },
  { id: 'b', title: 'Bravo' },
  { id: 'c', title: 'Charlie (recording)' },
  { id: 'd', title: 'Delta' },
];

type Handlers = Pick<ListSelectionOptions, 'onOpen' | 'onAttach' | 'onDelete' | 'onMove' | 'onExport'>;

/** A list the way the app wires it: a button per row that opens, the hook on top. */
function List(props: Handlers & { resetKey?: string; label?: string }) {
  const rows = ROWS;
  const sel = useListSelection({
    ids: rows.map((r) => r.id),
    reasonNotSelectable: (id) => id === 'c' ? 'Being recorded — can’t be selected yet' : null,
    resetKey: props.resetKey,
    ...props,
  });
  return (
    <MotionProvider>
      <div {...sel.listProps}>
        <ul {...sel.gridProps} aria-label={props.label ?? 'Things'}>
          {rows.map((r) => (
            <li key={r.id} {...sel.rowProps(r.id)}>
              <div role="gridcell">
                <button type="button" onClick={() => props.onOpen?.(r.id)}>
                  <SelectionCheckbox checked={sel.selected.has(r.id)} reason={sel.reasonOf(r.id)} />
                  {r.title}
                </button>
              </div>
            </li>
          ))}
        </ul>
        <SelectionBar selection={sel} count={sel.selected.size} variant="compact" onClear={sel.clear}
          sets={[{ id: 'all', label: 'All', ids: ['a', 'b', 'c', 'd'] }, { id: 'ends', label: 'Ends', ids: ['a', 'd'] },
            { id: 'other', label: 'Not in this list', ids: ['foreign'] }]}
          actions={[{ id: 'move', label: 'Move to…', icon: 'folder', shortcut: '⌘⇧M', onSelect: () => props.onMove?.([...sel.selected]) }]}
          more={[{ id: 'export', label: 'Export .md', icon: 'export', shortcut: '⌘⇧E', onSelect: () => props.onExport?.([...sel.selected]) }]} />
        <ShortcutsPopover open={sel.shortcutsOpen} onClose={() => sel.setShortcutsOpen(false)} anchorRef={sel.listRef}
          has={{ move: true, attach: true, delete: true, export: true }} />
      </div>
    </MotionProvider>
  );
}

const row = (name: string): Element => screen.getByRole('button', { name: new RegExp(`^${name}`) }).closest('[role="row"]')!;
const selectedIds = () => screen.getAllByRole('row').filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.getAttribute('data-sel-id'));

function WithField() {
  const sel = useListSelection({ ids: ['a'] });
  return (
    <div {...sel.listProps}>
      <input aria-label="Name" />
      <ul {...sel.gridProps} aria-label="L"><li {...sel.rowProps('a')}><div role="gridcell"><button type="button">A</button></div></li></ul>
    </div>
  );
}

function Switching() {
  const [key, setKey] = useState('one');
  return <><button type="button" onClick={() => setKey('two')}>Other folder</button><List resetKey={key} /></>;
}

describe('useListSelection (0.3.1 F2/F5)', () => {
  it.each(['full', 'calm', 'off'])('holding a row for a third of a second selects it and consumes its release click (%s)', (motion) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const before = document.documentElement.dataset.motion;
    document.documentElement.dataset.motion = motion;
    try {
      const onOpen = vi.fn();
      render(<List onOpen={onOpen} />);
      const alpha = screen.getByRole('button', { name: /^Alpha/ });
      fireEvent.pointerDown(alpha, { button: 0, pointerId: 7, isPrimary: true, clientX: 30, clientY: 30 });
      act(() => { vi.advanceTimersByTime(329); });
      expect(selectedIds()).toEqual([]);
      act(() => { vi.advanceTimersByTime(1); });
      expect(selectedIds()).toEqual(['a']);
      expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBeInTheDocument();
      expect(onOpen).not.toHaveBeenCalled();
      fireEvent.pointerUp(alpha, { pointerId: 7 });
      fireEvent.click(alpha, { detail: 1 });
      expect(selectedIds()).toEqual(['a']);
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      cleanup();
      if (before === undefined) {
        delete document.documentElement.dataset.motion;
      }
      else {
        document.documentElement.dataset.motion = before;
      }
      vi.useRealTimers();
    }
  });

  it.each([0, 500])('leaves native drag-start untouched after %s ms on a row', (delay) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      render(<List />);
      const alpha = screen.getByRole('button', { name: /^Alpha/ });
      fireEvent.pointerDown(alpha, { button: 0, pointerId: 7, isPrimary: true, clientX: 30, clientY: 30 });
      act(() => { vi.advanceTimersByTime(delay); });
      fireEvent.pointerMove(alpha, { pointerId: 7, clientX: 40, clientY: 30 });
      expect(selectedIds()).toEqual(delay >= 330 ? ['a'] : []);
      const drag = new Event('dragstart', { bubbles: true, cancelable: true });
      alpha.dispatchEvent(drag);
      expect(drag.defaultPrevented).toBe(false);
      fireEvent.pointerUp(alpha, { pointerId: 7 });
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('can cancel a marquee without a foreign pointer ending it or the next click being swallowed', () => {
    const onOpen = vi.fn();
    render(<List onOpen={onOpen} />);
    const list = screen.getByRole('grid', { name: 'Things' }).parentElement!;
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 240, 220));
    vi.spyOn(row('Alpha'), 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 210, 25));
    fireEvent.pointerDown(list, { button: 0, isPrimary: true, pointerId: 7, clientX: 230, clientY: 90 });
    fireEvent.pointerMove(list, { pointerId: 7, clientX: 0, clientY: 0 });
    expect(selectedIds()).toEqual(['a']);
    fireEvent.scroll(list);
    expect(document.querySelector('.kb-selection-band')).toBeInTheDocument();
    fireEvent.pointerCancel(list, { pointerId: 8 });
    expect(document.querySelector('.kb-selection-band')).toBeInTheDocument();
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(document.querySelector('.kb-selection-band')).toBeNull();
    expect(selectedIds()).toEqual([]);
    const alpha = screen.getByRole('button', { name: /^Alpha/ });
    fireEvent.pointerDown(alpha, { button: 0, isPrimary: true, pointerId: 9 });
    fireEvent.click(alpha, { detail: 1 });
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('Space enters selection and Done restores focus to the row', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<List onOpen={onOpen} />);
    const alpha = screen.getByRole('button', { name: /^Alpha/ });
    alpha.focus();
    await user.keyboard(' ');
    const bar = screen.getByRole('toolbar', { name: 'Selection actions' });
    expect(selectedIds()).toEqual(['a']);
    await user.click(within(bar).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(alpha).toHaveFocus();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('shows shortcut help for the first three selections, without removing keyboard selection afterwards', async () => {
    const user = userEvent.setup();
    render(<List />);
    for (let use = 1; use <= 4; use++) {
      screen.getByRole('button', { name: /^Alpha/ }).focus();
      await user.keyboard(' ');
      const bar = screen.getByRole('toolbar', { name: 'Selection actions' });
      if (use <= 3) {
        expect(bar).toHaveAccessibleDescription(/range/);
      }
      else {
        expect(bar).not.toHaveAccessibleDescription(/range/);
      }
      if (use === 4) {
        expect(selectedIds()).toEqual(['a']);
      }
      await user.click(screen.getByRole('button', { name: 'Done' }));
    }
  });

  it('Select all and action menu widen or narrow without selecting unavailable or foreign IDs', async () => {
    const user = userEvent.setup();
    render(<List />);
    screen.getByRole('button', { name: /^Alpha/ }).focus();
    await user.keyboard(' ');
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Select all' }));
    expect(selectedIds()).toEqual(['a', 'b', 'd']);
    const actions = screen.getByRole('button', { name: 'More actions' });
    await user.click(actions);
    expect(screen.getByRole('menuitem', { name: /Not in this list/ })).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('menuitem', { name: /^Deselect: Ends/ }));
    expect(selectedIds()).toEqual(['b']);
    await user.click(actions);
    await user.click(screen.getByRole('menuitem', { name: /^Select: Ends/ }));
    expect(selectedIds()).toEqual(['a', 'b', 'd']);
    await user.click(actions);
    await user.click(screen.getByRole('menuitem', { name: 'Deselect all' }));
    expect(selectedIds()).toEqual([]);
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('removes targets whose eligibility changes without changing their IDs', () => {
    const { result, rerender } = renderHook(({ busy }) => useListSelection({ ids: ['a', 'b'],
      reasonNotSelectable: (id) => busy && id === 'a' ? 'Processing' : null }), { initialProps: { busy: false } });
    act(() => result.current.toggle('a'));
    expect(result.current.targets()).toEqual(['a']);
    rerender({ busy: true });
    expect(result.current.available).toEqual(['b']);
    expect(result.current.ordered).toEqual([]);
    expect(result.current.targets()).toEqual([]);
  });

  it('choosing a set replaces existing targets and keeps the reference fixed until cleared', () => {
    const { result } = renderHook(() => useListSelection({ ids: ['a', 'b', 'c'],
      reasonNotSelectable: (id) => id === 'c' ? 'Unavailable' : null }));
    act(() => result.current.choose(['a', 'a', 'c', 'foreign']));
    expect(result.current.ordered).toEqual(['a']);
    expect(result.current.available).toEqual(['a', 'b']);
    const reference = result.current.reference;
    act(() => result.current.toggle('b'));
    act(() => result.current.choose(['b']));
    expect(result.current.ordered).toEqual(['b']);
    expect(result.current.reference).toBe(reference);
    act(() => result.current.clear());
    expect(result.current.selecting).toBe(false);
    expect(result.current.reference).toBeNull();
  });

  it.each([false, true])('rubber band from empty space is reversible and respects add mode (%s)', (add) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      render(<List />);
      const grid = screen.getByRole('grid', { name: 'Things' });
      const list = grid.parentElement!;
      vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 240, 220));
      for (const [i, r] of within(grid).getAllByRole('row').entries()) {
        vi.spyOn(r, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20 + i * 30, 210, 25));
      }
      if (add) {
        fireEvent.click(screen.getByRole('button', { name: /^Alpha/ }), { metaKey: true });
      }
      fireEvent.pointerDown(list, { button: 0, isPrimary: true, pointerId: 17, clientX: 230, clientY: 150, metaKey: add });
      fireEvent.pointerMove(list, { pointerId: 17, clientX: 0, clientY: 25 });
      expect(document.querySelector('.kb-selection-band')).toBeInTheDocument();
      expect(selectedIds()).toEqual(['a', 'b', 'd']);
      fireEvent.pointerMove(list, { pointerId: 17, clientX: 0, clientY: 100 });
      expect(selectedIds()).toEqual(add ? ['a', 'd'] : ['d']);
      fireEvent.pointerUp(list, { pointerId: 17 });
      expect(document.querySelector('.kb-selection-band')).toBeNull();
      expect(selectedIds()).toEqual(add ? ['a', 'd'] : ['d']);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('a plain click keeps opening; ⌘-click and the box select without opening; then a plain click toggles', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<List onOpen={onOpen} />);
    expect(screen.getByRole('grid', { name: 'Things' })).toHaveAttribute('aria-multiselectable', 'true');
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    expect(onOpen).toHaveBeenCalledWith('a');
    expect(selectedIds()).toEqual([]);
    onOpen.mockClear();

    await user.keyboard('{Meta>}');
    await user.click(screen.getByRole('button', { name: /^Bravo/ }));
    await user.keyboard('{/Meta}');
    expect(selectedIds()).toEqual(['b']);
    // The box of another row adds it.
    await user.click(row('Delta').querySelector('[data-sel-box]')!);
    expect(selectedIds()).toEqual(['b', 'd']);
    // With a selection, a plain click toggles and opens nothing.
    await user.click(screen.getByRole('button', { name: /^Bravo/ }));
    expect(selectedIds()).toEqual(['d']);
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByRole('toolbar', { name: 'Selection actions', description: /^1 selected\b/ })).toBeInTheDocument();
  });

  it('the context Select command selects, preserves a selected group and skips unavailable rows', () => {
    render(<List />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Alpha/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select' }));
    expect(selectedIds()).toEqual(['a']);
    fireEvent.click(screen.getByRole('button', { name: /^Bravo/ }), { metaKey: true });
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Alpha/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select' }));
    expect(selectedIds()).toEqual(['a', 'b']);
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Delta/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select' }));
    expect(selectedIds()).toEqual(['d']);
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Charlie/ }));
    expect(selectedIds()).toEqual(['d']);
  });

  it('⇧-click selects a range and skips a row that can’t be selected; that row shows why', async () => {
    const user = userEvent.setup();
    render(<List />);
    await user.keyboard('{Meta>}');
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.keyboard('{/Meta}{Shift>}');
    await user.click(screen.getByRole('button', { name: /^Delta/ }));
    await user.keyboard('{/Shift}');
    expect(selectedIds()).toEqual(['a', 'b', 'd']);
    expect(row('Charlie').querySelector('[data-sel-box]')).toHaveAttribute('title', 'Being recorded — can’t be selected yet');
    // ⌘-click on it doesn't select it either.
    await user.keyboard('{Meta>}');
    await user.click(screen.getByRole('button', { name: /^Charlie/ }));
    await user.keyboard('{/Meta}');
    expect(selectedIds()).toEqual(['a', 'b', 'd']);
  });

  it('keyboard in the focused list: ↓ ⇧↓ Space ⌘A Esc ↩ ⌘↩ ⌘⇧M ⌘⌫ ⌘⇧E ⌘/', async () => {
    const user = userEvent.setup();
    const h = { onOpen: vi.fn(), onAttach: vi.fn(), onDelete: vi.fn(), onMove: vi.fn(), onExport: vi.fn() };
    render(<List {...h} />);
    act(() => screen.getByRole('button', { name: /^Alpha/ }).focus());
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('button', { name: /^Bravo/ })).toHaveFocus();
    await user.keyboard(' ');
    expect(selectedIds()).toEqual(['b']);
    expect(h.onOpen).not.toHaveBeenCalled();
    await user.keyboard('{Shift>}{ArrowDown}{ArrowDown}{/Shift}');
    expect(screen.getByRole('button', { name: /^Delta/ })).toHaveFocus();
    expect(selectedIds()).toEqual(['b', 'd']);
    await user.keyboard('{Escape}');
    expect(selectedIds()).toEqual([]);
    await user.keyboard('{Meta>}a{/Meta}');
    expect(selectedIds()).toEqual(['a', 'b', 'd']);
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    expect(h.onAttach).toHaveBeenCalledWith(['a', 'b', 'd']);
    await user.keyboard('{Meta>}{Shift>}m{/Shift}{/Meta}');
    expect(h.onMove).toHaveBeenCalledWith(['a', 'b', 'd']);
    await user.keyboard('{Meta>}{Backspace}{/Meta}');
    expect(h.onDelete).toHaveBeenCalledWith(['a', 'b', 'd']);
    await user.keyboard('{Meta>}{Shift>}e{/Shift}{/Meta}');
    expect(h.onExport).toHaveBeenCalledWith(['a', 'b', 'd']);
    await user.keyboard('{Enter}');
    expect(h.onOpen).toHaveBeenCalledWith('d');
    await user.keyboard('{Meta>}/{/Meta}');
    const pop = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(pop).toHaveTextContent('Attach selection to the chat');
    expect(pop).toHaveTextContent('⌘⇧M');
  });

  it('nothing selected: an action takes the focused row; ⌘, and ⌘K are left to the app', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();
    const onKey = vi.fn<(event: KeyboardEvent) => void>();
    window.addEventListener('keydown', onKey);
    render(<List onDelete={onDelete} />);
    act(() => screen.getByRole('button', { name: /^Bravo/ }).focus());
    await user.keyboard('{Meta>}{Backspace}{/Meta}');
    expect(onDelete).toHaveBeenCalledWith(['b']);
    await user.keyboard('{Meta>}k{/Meta}{Meta>},{/Meta}');
    const passed = onKey.mock.calls.flatMap(([e]) => e.metaKey && (e.key === 'k' || e.key === ',') ? [e] : []);
    expect(passed).toHaveLength(2);
    expect(passed.every((e) => !e.defaultPrevented)).toBe(true);
    window.removeEventListener('keydown', onKey);
  });

  it('keys typed in a text field inside the list are not taken', async () => {
    const user = userEvent.setup();
    render(<WithField />);
    await user.click(screen.getByRole('textbox', { name: 'Name' }));
    await user.keyboard('hello{Meta>}a{/Meta}');
    expect(screen.getByRole('row')).toHaveAttribute('aria-selected', 'false');
  });

  it('clears when the list changes (folder, filter) and drops rows that left the list', async () => {
    const user = userEvent.setup();
    render(<Switching />);
    await user.keyboard('{Meta>}');
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.keyboard('{/Meta}');
    expect(selectedIds()).toEqual(['a']);
    await user.click(screen.getByRole('button', { name: 'Other folder' }));
    expect(selectedIds()).toEqual([]);
  });

  it('one Actions menu contains the existing actions and keyboard shortcuts; Done clears', async () => {
    const user = userEvent.setup();
    const onExport = vi.fn();
    render(<List onExport={onExport} />);
    await user.click(row('Alpha').querySelector('[data-sel-box]')!);
    const bar = screen.getByRole('toolbar', { name: 'Selection actions', description: /^1 selected\b/ });
    expect(within(bar).getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual(['Move to…', 'More actions', 'Done']);
    await user.click(within(bar).getByRole('button', { name: 'More actions' }));
    expect(within(bar).getByRole('button', { name: 'Move to…' })).toBeInTheDocument();
    const item = await screen.findByRole('menuitem', { name: /Export \.md/ });
    expect(item).toHaveTextContent('⌘⇧E');
    await user.click(item);
    expect(onExport).toHaveBeenCalledWith(['a']);
    await user.click(within(bar).getByRole('button', { name: 'Done' }));
    expect(selectedIds()).toEqual([]);
  });
});

/** Two lists side by side, a plain button and a text field outside them (0.3.1 F7). */
function TwoLists() {
  return (
    <>
      <button type="button">Outside</button>
      <input aria-label="Field" />
      <List label="Things" />
      <OtherList />
    </>
  );
}

function OtherList() {
  const sel = useListSelection({ ids: ['x', 'y'] });
  return (
    <div {...sel.listProps} data-testid="other">
      <ul {...sel.gridProps} aria-label="Others">
        {['x', 'y'].map((id) => (
          <li key={id} {...sel.rowProps(id)}>
            <div role="gridcell"><button type="button"><SelectionCheckbox checked={sel.selected.has(id)} />{id === 'x' ? 'Xray' : 'Yankee'}</button></div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const selectedIn = (grid: string) => within(screen.getByRole('grid', { name: grid })).getAllByRole('row')
  .filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.getAttribute('data-sel-id'));
const selectingList = (grid: string) => screen.getByRole('grid', { name: grid }).closest('[data-selecting]');

describe('Finder-like selection (0.3.1 F7, F7-a)', () => {
  it('⌘A over the list under the pointer selects all of it, even with the focus in another list', async () => {
    const user = userEvent.setup();
    render(<TwoLists />);
    // The keyboard is in "Others", the pointer rests over "Things".
    act(() => screen.getByRole('button', { name: /^Xray/ }).focus());
    await user.hover(screen.getByRole('button', { name: /^Bravo/ }));
    await user.keyboard('{Meta>}a{/Meta}');
    expect(selectedIn('Things')).toEqual(['a', 'b', 'd']);
    expect(selectedIn('Others')).toEqual([]);
    expect(selectingList('Things')).not.toBeNull();
    expect(screen.getByRole('button', { name: /^Xray/ })).toHaveFocus();
  });

  it('⌘A over a list with the focus on the page selects it; Esc then clears it', async () => {
    const user = userEvent.setup();
    render(<TwoLists />);
    await user.hover(screen.getByRole('button', { name: /^Yankee/ }));
    act(() => {
      const active = document.activeElement;
      if (active && Object.prototype.isPrototypeOf.call(HTMLElement.prototype, active)) {
        HTMLElement.prototype.blur.call(active);
      }
    });
    await user.keyboard('{Meta>}a{/Meta}');
    expect(selectedIn('Others')).toEqual(['x', 'y']);
    await user.keyboard('{Escape}');
    expect(selectedIn('Others')).toEqual([]);
  });

  it('pointer outside every list: ⌘A stays with the focused list; in a text field it is the text’s', async () => {
    const user = userEvent.setup();
    render(<TwoLists />);
    await user.hover(screen.getByRole('button', { name: 'Outside' }));
    act(() => screen.getByRole('button', { name: /^Xray/ }).focus());
    await user.keyboard('{Meta>}a{/Meta}');
    expect(selectedIn('Others')).toEqual(['x', 'y']);
    expect(selectedIn('Things')).toEqual([]);
    await user.keyboard('{Escape}');
    // Typing in a field, even with the pointer resting over a list: the field keeps ⌘A.
    await user.click(screen.getByRole('textbox', { name: 'Field' }));
    await user.hover(screen.getByRole('button', { name: /^Alpha/ }));
    await user.keyboard('{Meta>}a{/Meta}');
    expect(selectedIn('Things')).toEqual([]);
  });

  it('a click on empty space of the list or anywhere outside clears it at once', async () => {
    const user = userEvent.setup();
    render(<TwoLists />);
    await user.keyboard('{Meta>}');
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.click(screen.getByRole('button', { name: /^Bravo/ }));
    await user.keyboard('{/Meta}');
    expect(selectedIn('Things')).toEqual(['a', 'b']);
    await user.click(screen.getByRole('button', { name: 'Outside' }));
    expect(selectedIn('Things')).toEqual([]);
    expect(selectingList('Things')).toBeNull();

    await user.click(row('Alpha').querySelector('[data-sel-box]')!);
    expect(selectedIn('Things')).toEqual(['a']);
    // Empty space inside the list (not a row): clears too.
    await user.click(screen.getByRole('grid', { name: 'Things' }));
    expect(selectedIn('Things')).toEqual([]);

    // A row of another list starts over there.
    await user.click(row('Alpha').querySelector('[data-sel-box]')!);
    await user.keyboard('{Meta>}');
    await user.click(screen.getByRole('button', { name: /^Xray/ }));
    await user.keyboard('{/Meta}');
    expect(selectedIn('Things')).toEqual([]);
    expect(selectedIn('Others')).toEqual(['x']);
  });

  it('clicks on the selection bar, its menu and a confirmation window do not count as outside', async () => {
    const user = userEvent.setup();
    const onExport = vi.fn();
    function WithDialog() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <List onExport={onExport} onMove={() => setOpen(true)} />
          {open && createPortal(<div role="dialog" aria-label="Move 2 things?"><button type="button" onClick={() => setOpen(false)}>Cancel</button></div>, document.body)}
        </>
      );
    }
    render(<WithDialog />);
    await user.click(row('Alpha').querySelector('[data-sel-box]')!);
    await user.click(row('Bravo').querySelector('[data-sel-box]')!);
    const bar = screen.getByRole('toolbar', { name: 'Selection actions', description: /^2 selected\b/ });
    const actions = within(bar).getByRole('button', { name: 'More actions' });
    await user.click(actions);
    await user.click(await screen.findByRole('menuitem', { name: /Export \.md/ }));
    expect(onExport).toHaveBeenCalledWith(['a', 'b']);
    expect(selectedIds()).toEqual(['a', 'b']);
    await user.click(within(bar).getByRole('button', { name: 'Move to…' }));
    await user.click(within(screen.getByRole('dialog', { name: 'Move 2 things?' })).getByRole('button', { name: 'Cancel' }));
    expect(selectedIds()).toEqual(['a', 'b']);
  });

  it('the ⌘/ list names ⌘A over a list', async () => {
    const user = userEvent.setup();
    render(<List />);
    act(() => screen.getByRole('button', { name: /^Alpha/ }).focus());
    await user.keyboard('{Meta>}/{/Meta}');
    const pop = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(pop).toHaveTextContent('⌘A over a list — select all in it');
  });
});

/** In jsdom, model the string store used by an internal item drag. */
class ItemsDataTransfer implements DataTransfer {
  dropEffect: DataTransfer['dropEffect'] = 'none';
  effectAllowed: DataTransfer['effectAllowed'] = 'all';

  constructor(private readonly data = new Map<string, string>()) {}

  get types() { return [...this.data.keys()]; }
  get files(): FileList { throw new Error('Unexpected file access in a fixture item drag'); }
  get items(): DataTransferItemList { throw new Error('Unexpected item-list access in a fixture item drag'); }

  setData(format: string, value: string): void { this.data.set(format, value); }
  getData(format: string): string { return this.data.get(format) ?? ''; }

  clearData(format?: string): void {
    if (format === undefined) { this.data.clear(); }
    else { this.data.delete(format); }
  }

  setDragImage(): void { throw new Error('Unexpected drag image in an item payload test'); }
}

describe('drag payload (application/x-skaz-items)', () => {
  it('writes [{type, id}] under the SKAZ MIME and reads it back; the current drag is known while it lasts', () => {
    const data = new Map<string, string>();
    const dt = new ItemsDataTransfer(data);
    startItemsDrag(dt, { items: [{ type: 'material', id: 'm1' }, { type: 'material', id: 'm2' }], title: 'Lecture', blocked: null });
    expect(JSON.parse(data.get(ITEMS_MIME)!)).toEqual([{ type: 'material', id: 'm1' }, { type: 'material', id: 'm2' }]);
    expect(currentDrag()?.items).toHaveLength(2);
    expect(readDragItems(dt)).toEqual([{ type: 'material', id: 'm1' }, { type: 'material', id: 'm2' }]);
    endItemsDrag();
    expect(currentDrag()).toBeNull();
    data.set(ITEMS_MIME, '[{"type":"folder","id":"x"}]');
    expect(readDragItems(dt)).toBeNull();
  });
});

describe('Toast', () => {
  it('says what happened, offers Undo once and goes away by itself', async () => {
    vi.useFakeTimers();
    const undo = vi.fn();
    const onClose = vi.fn();
    render(<MotionProvider><Toast toast={{ id: 1, text: 'Moved 2 materials to «Physics»', action: { label: 'Undo', run: undo } }} onClose={onClose} /></MotionProvider>);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Moved 2 materials to «Physics»');
    fireEvent.click(within(status).getByRole('button', { name: 'Undo' }));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(10_000); });
    vi.useRealTimers();
  });

  it('closes on its own after a while', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(<MotionProvider><Toast toast={{ id: 2, text: 'Already in «Physics»' }} onClose={onClose} /></MotionProvider>);
    act(() => { vi.advanceTimersByTime(8000); });
    expect(onClose).toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('drag end knows whether a target took the drop', () => {
  it('true after a target in the window marked the drop, false when the drag was abandoned', () => {
    startItemsDrag(new ItemsDataTransfer(), { items: [{ type: 'material', id: 'm1' }], title: 'A', blocked: null });
    markItemsDropped();
    expect(endItemsDrag()).toBe(true);
    expect(currentDrag()).toBeNull();
    startItemsDrag(new ItemsDataTransfer(), { items: [{ type: 'material', id: 'm1' }], title: 'A', blocked: null });
    expect(endItemsDrag()).toBe(false);
  });
});

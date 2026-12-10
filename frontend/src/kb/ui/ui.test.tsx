import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startTransition, Suspense, useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  Banner, Button, Chip, EmptyState, Icon, ICON_NAMES, ICON_STROKE, Menu, Modal, Popover, Segmented, Spinner, Switch, TextField,
} from './index';
import { boundaryFor, placePopup } from './geometry';
import { MotionProvider } from './motion';
import { Toast, TOAST_SHOW_MS } from './Toast';

it('expires the visible toast through the committed callback during a suspended same-ID render', () => {
  const committed = vi.fn();
  const pending = vi.fn();
  const attempted = vi.fn();
  const toast = { id: 1, text: 'Visible toast' };
  const suspended = new Promise<never>(() => { /* The update is never committed. */ });
  function Barrier({ wait }: { wait: boolean }) {
    if (wait) { attempted(); throw suspended; }
    return null;
  }
  function View() {
    const [wait, setWait] = useState(false);
    return <>
      <button type="button" onClick={() => startTransition(() => setWait(true))}>Start transition</button>
      <Suspense fallback={null}>
        <Toast toast={toast} onClose={wait ? pending : committed} />
        <Barrier wait={wait} />
      </Suspense>
    </>;
  }
  vi.useFakeTimers();
  const view = render(<View />);
  try {
    act(() => { screen.getByRole('button', { name: 'Start transition' }).click(); });
    expect(attempted).toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Visible toast');
    act(() => { vi.advanceTimersByTime(TOAST_SHOW_MS); });
    expect(committed).toHaveBeenCalledTimes(1);
    expect(pending).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

// Where each concept's glyph comes from (animated-icons spec §3).
const HUGE_CONCEPTS = ['chats', 'materials', 'bell', 'copy', 'retry', 'close', 'web', 'quote', 'mic', 'settings', 'search', 'more', 'pencil', 'chevronDown', 'stop', 'share', 'compass'];
const ANIMATED_CONCEPTS = ['send', 'newChat', 'check'];

function blurActiveElement() {
  const target = document.activeElement;
  if (!target || !('blur' in target) || typeof target.blur !== 'function') { throw new Error('Expected a focused element'); }
  HTMLElement.prototype.blur.call(target);
}

function FocusModalHarness() {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" onClick={() => setOpen(true)}>Open modal</button>
    {open && <Modal open onClose={() => setOpen(false)} title="Choose a name" bare>
      <input aria-label="Name" autoFocus />
      <button type="button" onClick={() => setOpen(false)}>Done</button>
    </Modal>}
  </>;
}

it('restores the opener when a newly mounted modal auto-focuses a child', async () => {
  const user = userEvent.setup();
  render(<FocusModalHarness />);
  const opener = screen.getByRole('button', { name: 'Open modal' });
  await user.click(opener);
  expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Done' }));
  expect(opener).toHaveFocus();
});

describe('Icon', () => {
  it('is decorative by default: hidden from assistive tech, not focusable, stroke 1.5 on a static glyph', () => {
    const { container } = render(<Icon name="graph" />);
    const svg = container.querySelector('svg')!;
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('focusable', 'false');
    expect(svg).toHaveAttribute('data-icon', 'graph');
    expect(svg).toHaveAttribute('data-set', 'lucide');
    expect(svg.getAttribute('stroke-width')).toBe(String(ICON_STROKE));
    expect(ICON_STROKE).toBe(1.5);
    expect(svg).toHaveAttribute('width', '16');
    expect(svg).toHaveClass('kb-icon');
  });

  it('library icons carry the same markers on their root: aria-hidden, focusable, data-icon, data-set, class', () => {
    for (const [name, set] of [['settings', 'huge'], ['send', 'lucide-animated']] as const) {
      // `play` makes the animated Lucide shapes use the library (without it they stay a static svg).
      const { container, unmount } = render(<Icon name={name} className="extra" size={18} play={0} />);
      const root = container.querySelector('[data-icon]')!;
      expect(root.tagName, name).toBe('DIV');
      expect(root).toHaveAttribute('data-icon', name);
      expect(root).toHaveAttribute('data-set', set);
      expect(root).toHaveAttribute('aria-hidden', 'true');
      expect(root).toHaveAttribute('focusable', 'false');
      expect(root).toHaveClass('kb-icon', 'kb-icon--lib', 'extra');
      expect(root.querySelector('svg')).toHaveAttribute('width', '18');
      expect(root.querySelector('svg')).toHaveAttribute('height', '18');
      unmount();
    }
  });

  it('never puts a div inside a paragraph: ✓, ↑ and the pen stay a static svg where they do not play', () => {
    for (const name of ['check', 'send', 'newChat'] as const) {
      const { container, unmount } = render(<p><Icon name={name} /></p>);
      expect(container.querySelector('p div'), name).toBeNull();
      expect(container.querySelector('p > svg')).toHaveAttribute('data-set', 'lucide-animated');
      unmount();
    }
  });

  it('a banner text can hold Hugeicons glyphs (divs) without a div inside a paragraph', () => {
    const { container } = render(<Banner tone="warning" title="Speech is off.">Reason <span><Icon name="close" size={12} />Stopped: live</span></Banner>);
    expect(container.querySelector('[data-icon="close"]')).not.toBeNull();
    expect(container.querySelector('p div')).toBeNull();
  });

  it('is announced only when it carries meaning on its own — static glyph or library icon', () => {
    render(<Icon name="warning" label="Needs attention" size={20} />);
    const img = screen.getByRole('img', { name: 'Needs attention' });
    expect(img).not.toHaveAttribute('aria-hidden');
    expect(img).toHaveAttribute('width', '20');
    render(<Icon name="chats" label="Conversation" />);
    const lib = screen.getByRole('img', { name: 'Conversation' });
    expect(lib).not.toHaveAttribute('aria-hidden');
    expect(lib).toHaveAttribute('data-icon', 'chats');
  });

  it('takes its glyph from the right source: 15 Huge shapes, 3 animated Lucide, every other concept static Lucide', () => {
    expect(ICON_NAMES.length).toBeGreaterThan(90);
    expect(new Set(ICON_NAMES).size).toBe(ICON_NAMES.length);
    for (const name of ICON_NAMES) {
      const { container, unmount } = render(<Icon name={name} />);
      const root = container.querySelector('[data-icon]')!;
      const want = HUGE_CONCEPTS.includes(name) ? 'huge' : ANIMATED_CONCEPTS.includes(name) ? 'lucide-animated' : 'lucide';
      expect(root.getAttribute('data-set'), name).toBe(want);
      unmount();
    }
    for (const name of [...HUGE_CONCEPTS, ...ANIMATED_CONCEPTS]) {
      expect(ICON_NAMES).toContain(name);
    }
  });

  it('maps every concept to a drawn glyph (no empty icons), the static gears keep their Lucide class', () => {
    for (const name of ICON_NAMES) {
      const { container, unmount } = render(<Icon name={name} />);
      const svg = container.querySelector('svg')!;
      expect(svg.children.length, name).toBeGreaterThan(0);
      unmount();
    }
    const { container } = render(<Icon name="graph" />);
    expect(container.querySelector('svg')!.getAttribute('class')).toContain('lucide-waypoints');
  });

  it('stroke is 1.5 for every icon: the stylesheet overrides the library’s hard-coded 2', () => {
    const css = readFileSync(resolve(__dirname, '../styles/ui.css'), 'utf8');
    expect(css).toMatch(new RegExp(`\\.kb-icon svg, svg\\.kb-icon \\{ stroke-width: ${ICON_STROKE}; \\}`));
    const style = document.createElement('style');
    style.textContent = css;
    document.head.append(style);
    try {
      for (const name of ['settings', 'send', 'graph'] as const) {
        const { container, unmount } = render(<Icon name={name} />);
        expect(getComputedStyle(container.querySelector('svg')!).strokeWidth, name).toBe(String(ICON_STROKE));
        unmount();
      }
      // The library draws strokeWidth="2" itself: that is what the rule has to beat.
      const { container } = render(<Icon name="settings" />);
      expect(container.querySelector('svg')!.getAttribute('stroke-width')).toBe('2');
    } finally {
      style.remove();
    }
  });
});

function ModalHarness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>Open dialog</button>
      <button type="button">Behind</button>
      <Modal open={open} onClose={() => { onClose?.(); setOpen(false); }} title="Example">
        <div>
          <button type="button">First</button>
          <input aria-label="Middle" />
          <button type="button">Last</button>
        </div>
      </Modal>
    </div>
  );
}

const body = (open: boolean) => <MotionProvider><Modal open={open} onClose={() => {}} title="Quick reopen"><button type="button">Inside</button></Modal></MotionProvider>;

describe('Modal', () => {
  it('revives an exiting layer when reopened before its exit animation finishes', () => {
    const view = render(body(true));
    const layer = screen.getByRole('dialog', { name: 'Quick reopen' }).closest('.kb-modal-layer');
    expect(layer).not.toBeNull();
    view.rerender(body(false));
    expect(layer).toBeInTheDocument();
    expect(layer).toHaveAttribute('inert');
    view.rerender(body(true));
    expect(layer).not.toHaveAttribute('inert');
    expect(within(screen.getByRole('dialog', { name: 'Quick reopen' })).getByRole('button', { name: 'Close' })).toHaveFocus();
  });

  it('moves focus inside, traps Tab in both directions, closes on Escape and returns focus', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ModalHarness onClose={onClose} />);
    const opener = screen.getByRole('button', { name: 'Open dialog' });
    await user.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Example' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    // First focusable is the header's close button.
    const close = within(dialog).getByRole('button', { name: 'Close' });
    await waitFor(() => expect(close).toHaveFocus());
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'First' })).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'Last' })).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: 'Last' })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    // Focus is back on the opener immediately, not after the exit animation.
    expect(opener).toHaveFocus();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('makes the background inert while open and releases it on close', async () => {
    const user = userEvent.setup();
    const { container } = render(<ModalHarness />);
    await user.click(screen.getByRole('button', { name: 'Open dialog' }));
    await screen.findByRole('dialog');
    expect(container.closest('body > *')).toHaveAttribute('inert');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(container.closest('body > *')).not.toHaveAttribute('inert');
  });

  it('closes on a scrim click unless the dialog forbids it', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Modal open onClose={onClose} title="Pinned" dismissOnScrim={false} dismissOnEscape={false} testId="m"><p>Body</p></Modal>);
    await user.click(screen.getByTestId('m-scrim'));
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Escape still closes the topmost dialog when the focus fell to <body> (QA A32, A29)', async () => {
    const user = userEvent.setup();
    const lower = vi.fn();
    const upper = vi.fn();
    render(
      <>
        <Modal open onClose={lower} title="Lower" testId="lower"><button type="button">L</button></Modal>
        <Modal open onClose={upper} title="Upper" testId="upper"><button type="button">U</button></Modal>
      </>,
    );
    blurActiveElement();
    expect(document.activeElement).toBe(document.body);
    await user.keyboard('{Escape}');
    expect(upper).toHaveBeenCalledTimes(1);
    expect(lower).not.toHaveBeenCalled();
  });

  it('a dialog that can’t be dismissed takes the focus back instead of closing', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Modal open onClose={onClose} title="Pinned" dismissOnEscape={false} testId="m"><button type="button">B</button></Modal>);
    blurActiveElement();
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('m').contains(document.activeElement)).toBe(true);
  });
});

describe('Banner', () => {
  it('announces errors as alerts and the rest as status, with the icon hidden', () => {
    const { rerender } = render(<Banner tone="error" title="Couldn’t download.">No space left.</Banner>);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Couldn’t download. No space left.');
    expect(alert.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    rerender(<Banner tone="warning" title="Model isn’t downloaded." />);
    expect(screen.getByRole('status')).toHaveAttribute('data-tone', 'warning');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows real progress only when a value is given', () => {
    const { rerender } = render(<Banner tone="progress" title="Downloading — 42%." progress={42} progressLabel="Download" />);
    const bar = screen.getByRole('progressbar', { name: 'Download' });
    expect(bar).toHaveAttribute('aria-valuenow', '42');
    rerender(<Banner tone="progress" title="Downloading." />);
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });
});

function ComputerAudioSwitch() {
  const [on, setOn] = useState(false);
  return <Switch label="Computer audio" checked={on} onChange={setOn} />;
}

function ThemeChoice() {
  const [v, setV] = useState<'a' | 'b' | 'c'>('a');
  return <Segmented label="Theme" value={v} onChange={setV}
    options={[{ value: 'a', label: 'System' }, { value: 'b', label: 'Light' }, { value: 'c', label: 'Dark' }]} />;
}

function ModeChoice() {
  const [v, setV] = useState<'a' | 'b' | 'c'>('a');
  return <Segmented label="Mode" value={v} onChange={setV}
    options={[{ value: 'a', label: 'One' }, { value: 'b', label: 'Two', disabled: true }, { value: 'c', label: 'Three' }]} />;
}

function LibrarySourceChoice() {
  const [v, setV] = useState<'all' | 'only'>('all');
  return (
    <Segmented label="Library sources" value={v} onChange={setV}
      options={[{ value: 'all', label: 'All sources' }, { value: 'only', label: 'Only these' }]} />
  );
}

function GrowingPopover() {
  const anchor = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button ref={anchor} type="button" data-anchor="1">1</button>
      <Popover open onClose={() => undefined} anchorRef={anchor} label="Source" autoFocus={false}><p>text</p></Popover>
    </>
  );
}

describe('Switch and Segmented', () => {
  it('Switch toggles with Space and Enter and reports its state', async () => {
    const user = userEvent.setup();
    render(<ComputerAudioSwitch />);
    const sw = screen.getByRole('switch', { name: 'Computer audio' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    await user.tab();
    expect(sw).toHaveFocus();
    await user.keyboard(' ');
    expect(sw).toHaveAttribute('aria-checked', 'true');
    await user.keyboard('{Enter}');
    expect(sw).toHaveAttribute('aria-checked', 'false');
  });

  it('a disabled Switch does not change', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Switch label="Later" checked={false} disabled onChange={onChange} />);
    await user.click(screen.getByRole('switch'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('Segmented is a radiogroup; arrows move the choice', async () => {
    const user = userEvent.setup();
    render(<ThemeChoice />);
    expect(screen.getByRole('radiogroup', { name: 'Theme' })).toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole('radio', { name: 'System' })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: 'Light' })).toHaveAttribute('aria-checked', 'true');
    // Focus follows the choice at once (not a frame later): the next arrow starts from it.
    expect(screen.getByRole('radio', { name: 'Light' })).toHaveFocus();
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(screen.getByRole('radio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Dark' })).toHaveFocus();
  });

  it('Segmented arrows skip disabled options and keep focus on the chosen one', async () => {
    const user = userEvent.setup();
    render(<ModeChoice />);
    await user.tab();
    for (const [key, name] of [['{ArrowRight}', 'Three'], ['{ArrowRight}', 'One'], ['{ArrowLeft}', 'Three'], ['{ArrowDown}', 'One']] as const) {
      await user.keyboard(key);
      expect(screen.getByRole('radio', { name })).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByRole('radio', { name })).toHaveFocus();
    }
  });

  it('Segmented indicator animates in local button coordinates without vertical drift when its container moves', async () => {
    const user = userEvent.setup();
    const frames: Array<Array<Keyframe>> = [];
    const origAnimate = Element.prototype.animate;
    const animate = vi.fn(function (this: Element, kf: Array<Keyframe> | PropertyIndexedKeyframes | null) {
      if (this.classList.contains('kb-seg__ind') && Array.isArray(kf)) {
        frames.push(kf);
      }
      return { cancel: () => {}, finish: () => {}, play: () => {}, pause: () => {} };
    });
    Object.defineProperty(Element.prototype, 'animate', { configurable: true, writable: true, value: animate });
    try {
      render(<LibrarySourceChoice />);
      const allBtn = screen.getByRole('radio', { name: 'All sources' });
      const onlyBtn = screen.getByRole('radio', { name: 'Only these' });
      Object.defineProperty(allBtn, 'offsetLeft', { configurable: true, get: () => 2 });
      Object.defineProperty(allBtn, 'offsetTop', { configurable: true, get: () => 2 });
      Object.defineProperty(allBtn, 'offsetWidth', { configurable: true, get: () => 88 });
      Object.defineProperty(onlyBtn, 'offsetLeft', { configurable: true, get: () => 92 });
      Object.defineProperty(onlyBtn, 'offsetTop', { configurable: true, get: () => 2 });
      Object.defineProperty(onlyBtn, 'offsetWidth', { configurable: true, get: () => 84 });

      await user.click(onlyBtn);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toEqual([
        { transform: `translate(-90px, 0px) scale(${88 / 84}, 1)`, transformOrigin: 'left center' },
        expect.objectContaining({ transform: expect.stringMatching(/^translate\(-[\d.]+px, 0px\) scale\(1\.06, \.93\)$/) }),
        { transform: 'translate(0px, 0px) scale(1, 1)', transformOrigin: 'left center' },
      ]);
    } finally {
      Element.prototype.animate = origAnimate;
    }
  });
});

describe('Other primitives', () => {
  it('Button variants and busy state keep their label', () => {
    render(<><Button variant="fill">Next</Button><Button variant="danger" busy>Delete</Button></>);
    expect(screen.getByRole('button', { name: 'Next' })).toHaveClass('kb-btn--fill');
    const del = screen.getByRole('button', { name: 'Delete' });
    expect(del).toHaveClass('kb-btn--danger');
    expect(del).toHaveAttribute('aria-busy', 'true');
  });

  it('Chip names the source type in words, not by an emoji', () => {
    render(<><Chip kind="recording" label="Lecture 5" meta="44:00" /><Chip kind="document" label="Textbook" meta="p. 31" onClick={() => undefined} /></>);
    expect(screen.getByLabelText('Recording: Lecture 5, 44:00')).toHaveTextContent('Lecture 544:00');
    expect(screen.getByRole('button', { name: 'Document: Textbook, p. 31' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/[\u{1F300}-\u{1FAFF}▶]/u);
  });

  it('TextField links its error to the input', () => {
    render(<TextField label="Folder name" error="An item with this name already exists." />);
    const input = screen.getByLabelText('Folder name');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('An item with this name already exists.');
  });

  it('Spinner and EmptyState speak plainly', () => {
    render(<><Spinner label="Reading the library" /><EmptyState icon="chats" title="No chats yet">Later.</EmptyState></>);
    expect(screen.getByRole('status')).toHaveTextContent('Reading the library');
    expect(screen.getByText('No chats yet')).toBeInTheDocument();
  });

  it('Menu: arrows move, Enter chooses, Escape returns focus to the trigger', async () => {
    const user = userEvent.setup();
    const rename = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      const ref = useRef<HTMLButtonElement | null>(null);
      return (
        <>
          <button ref={ref} type="button" onClick={() => setOpen(true)}>Actions</button>
          <Menu open={open} onClose={() => setOpen(false)} anchorRef={ref} label="Folder"
            items={[{ id: 'r', label: 'Rename', onSelect: rename }, { id: 'd', label: 'Delete', disabled: true, onSelect: vi.fn() }]} />
        </>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Actions' });
    await user.click(trigger);
    const menu = await screen.findByRole('menu', { name: 'Folder' });
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: 'Rename' })).toHaveFocus());
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    await screen.findByRole('menu');
    await user.keyboard('{Enter}');
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('a popover whose content grows after it opened is placed again: near the bottom it flips above (QA B10)', async () => {
    let observed: (() => void) | null = null;
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
    let height = 40;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.anchor) {
        return { left: 100, right: 120, top: 700, bottom: 720, width: 20, height: 20, x: 100, y: 700, toJSON: () => ({}) };
      }
      if (this.getAttribute('role') === 'dialog') {
        return { left: 0, right: 300, top: 0, bottom: height, width: 300, height, x: 0, y: 0, toJSON: () => ({}) };
      }
      return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    });
    const innerHeight = window.innerHeight;
    try {
      window.innerHeight = 800;
      render(<GrowingPopover />);
      const pop = await screen.findByRole('dialog', { name: 'Source' });
      await waitFor(() => expect(pop.style.top).toBe('726px')); // small: below the anchor
      height = 300; // the fragment text arrived
      act(() => observed?.());
      await waitFor(() => expect(pop.style.top).toBe('394px')); // flipped above, inside the window
    } finally {
      window.innerHeight = innerHeight;
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('popups are pulled back inside their column', () => {
    const bounds = { left: 100, top: 0, right: 400, bottom: 600 };
    expect(placePopup({ left: 350, top: 10, right: 380, bottom: 40 }, { width: 200, height: 100 }, 'bottom-start', bounds))
      .toEqual({ left: 192, top: 46 });
    expect(placePopup({ left: 110, top: 560, right: 140, bottom: 590 }, { width: 120, height: 100 }, 'bottom-start', bounds).top)
      .toBe(454);
  });
});

describe('EngineBadge (v42 colour brand marks)', () => {
  it('shows the bundled brand mark, not letters; decorative by default, named on request; sizes 16/20/32', async () => {
    const { EngineBadge } = await import('./EngineBadge');
    const { container } = render(
      <>
        <EngineBadge engine="codex" size={16} />
        <EngineBadge engine="claude_code" />
        <EngineBadge engine="hermes" size={32} label />
      </>,
    );
    const badges = Array.from(container.querySelectorAll<HTMLElement>('.kb-engine'));
    expect(badges.map((b) => b.textContent)).toEqual(['', '', '']);
    expect(container.textContent).not.toMatch(/Cx|CC|\bH\b/);
    const srcs = badges.map((b) => b.querySelector('img')!.getAttribute('src') ?? '');
    expect(srcs[0]).toMatch(/codex\.svg|^data:image\/svg/);
    expect(srcs[1]).toMatch(/claude-code\.svg|^data:image\/svg/);
    expect(srcs[2]).toMatch(/hermes\.png|^data:image\/png/);
    for (const src of srcs) { expect(src).not.toMatch(/^https?:/); } // bundled, never fetched (CSP)
    expect(badges.map((b) => b.style.getPropertyValue('--kb-engine-size'))).toEqual(['16px', '20px', '32px']);
    // Decorative: hidden with an empty alt; labelled: one image with the agent's name.
    expect(badges[0]).toHaveAttribute('aria-hidden', 'true');
    expect(badges[0]!.querySelector('img')).toHaveAttribute('alt', '');
    expect(screen.getAllByRole('img')).toHaveLength(1);
    expect(screen.getByRole('img', { name: 'Hermes Agent' })).toBe(badges[2]);
  });
});

function rail() {
  const pane = document.createElement('nav');
  pane.dataset.pane = 'rail';
  const button = document.createElement('button');
  pane.append(button);
  document.body.append(pane);
  pane.getBoundingClientRect = () => ({ left: 0, top: 0, right: 52, bottom: 800, width: 52, height: 800, x: 0, y: 0, toJSON: () => ({}) });
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1200);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
  return { button, done: () => { pane.remove(); vi.restoreAllMocks(); } };
}

describe('popup bounds (X7: rail tooltips sat on top of the icon)', () => {
  /** A 52 px rail column at the left of a 1200 × 800 window, with one 36 px button in it. */

  it('a popup placed out of its column (right) is bounded by the window, not the column', () => {
    const { button, done } = rail();
    expect(boundaryFor(button, { placement: 'right' })).toEqual({ left: 0, top: 0, right: 1200, bottom: 800 });
    done();
  });

  it('tooltips are bounded by the window whatever their placement', () => {
    const { button, done } = rail();
    expect(boundaryFor(button, { placement: 'bottom', scope: 'window' })).toEqual({ left: 0, top: 0, right: 1200, bottom: 800 });
    done();
  });

  it('a menu opening inside its column still stays in the column', () => {
    const { button, done } = rail();
    expect(boundaryFor(button, { placement: 'bottom-start' })).toEqual({ left: 0, top: 0, right: 52, bottom: 800 });
    done();
  });

  it('a popup placed to the right never covers its anchor, even in a narrow box', () => {
    const anchor = { left: 8, top: 100, right: 44, bottom: 136 };
    const column = { left: 0, top: 0, right: 52, bottom: 800 };
    // Pulled back into a 52 px box it would land on the icon: it flips or stays beside it instead.
    const placed = placePopup(anchor, { width: 70, height: 24 }, 'right', column);
    const covers = placed.left < anchor.right && placed.left + 70 > anchor.left;
    expect(covers).toBe(false);
    // In the window it sits to the right with the usual gap, centred on the icon.
    expect(placePopup(anchor, { width: 70, height: 24 }, 'right', { left: 0, top: 0, right: 1200, bottom: 800 }))
      .toEqual({ left: 50, top: 106 });
  });

  it('near the right edge of the window a right popup flips to the left of its anchor', () => {
    const anchor = { left: 1150, top: 100, right: 1186, bottom: 136 };
    expect(placePopup(anchor, { width: 100, height: 24 }, 'right', { left: 0, top: 0, right: 1200, bottom: 800 }))
      .toEqual({ left: 1044, top: 106 });
  });
});

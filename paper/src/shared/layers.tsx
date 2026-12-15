import { isPageHidden } from './visibility';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PropsWithChildren, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { clearToast, report, useNotice } from './state';
import { place as alignToAnchor, anim } from '../reference/core';
import {canFocus, isElement} from './dom';
import { Icon } from './icons';

function portal(target: string, children: ReactNode) {
  const node = document.querySelector(target);
  return node && createPortal(children, node);
}
export function Side({children}: PropsWithChildren) { return portal('.kb-side__in', children); }
export function Titlebar({children}: PropsWithChildren) { return portal('#tb-mid', children); }

type Closing = PropsWithChildren<{onClose: () => void; className?: string}>;
const focusable = 'button:not(:disabled),[href],input:not(:disabled),textarea:not(:disabled),[tabindex="0"],[contenteditable=true]';
const layers: Array<HTMLElement> = [];
function useLayer(close: () => void, modal: boolean, anchor?: HTMLElement) {
  const node = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  // The dialog's child may focus its input in an earlier layout effect.
  const [opener]=useState(()=>document.activeElement);
  useLayoutEffect(()=>{closeRef.current=close;},[close]);
  useLayoutEffect(() => {
    const el = node.current;
    if (!el) {return;}
    layers.push(el);
    if (!isPageHidden() && (modal || anchor)) {void anim(el,{opacity:[0,1]},{duration:0.12});}
    const previous = anchor ?? opener;
    if (modal && !el.contains(document.activeElement)) {
      (el.querySelector<HTMLElement>('[autofocus]') ?? el).focus({preventScroll:true});
    }
    function onKey(e: KeyboardEvent) {
      if (!el || e.defaultPrevented || e.isComposing || el !== layers.at(-1)) {return;}
      if (e.key === 'Escape') {
        e.preventDefault();
        closeRef.current();
      } else if (e.key === 'Tab' && modal) {
        const items = Array.from(el.querySelectorAll<HTMLElement>(focusable)).filter(x => x.getClientRects().length);
        const first = items.at(0), last = items.at(-1);
        if (!first || !last) { e.preventDefault(); el.focus(); return; }
        if (document.activeElement === el || !el.contains(document.activeElement) ||
            document.activeElement === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
    }
    function outside(e: PointerEvent) {
      if (el !== layers.at(-1) || !isElement(e.target)) {return;}
      if (anchor && !el?.contains(e.target) && !anchor.contains(e.target)) {closeRef.current();}
    }
    document.addEventListener('keydown', onKey);
    if (anchor) {document.addEventListener('pointerdown', outside, true);}
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', outside, true);
      layers.splice(layers.indexOf(el),1);
      if (canFocus(previous) && previous.isConnected &&
        (document.activeElement === document.body || el.contains(document.activeElement))) {
        previous.focus({preventScroll:true});
      }
    };
  },[modal,anchor,opener]);
  return node;
}

export function Aside({children, onClose, className}: Closing) {
  const ref = useLayer(onClose, false);
  useLayoutEffect(() => {
    const frame = document.querySelector<HTMLElement>('.kb-app');
    if (!frame) {return;}
    frame.dataset.aside = 'open';
    return () => { frame.dataset.aside = 'closed'; };
  },[]);
  return portal('.kb-aside__sheet', <div ref={ref} className={className} style={{display:'contents'}}>{children}</div>);
}
export function Dialog({title, onClose, children, className = '', hideTitle, custom}: Closing & {
  title: string; hideTitle?: boolean; custom?: boolean;
}) {
  const ref = useLayer(onClose, true);
  return portal('.kb-app', <div className="scrim" onMouseDown={e => { if (e.target === e.currentTarget) {onClose();} }}>
    <div className={('dialog '+className).trim()} role="dialog" aria-modal="true" aria-label={title} ref={ref} tabIndex={-1}>
      {!hideTitle && !custom && <h3>{title}</h3>}
      {children}
    </div>
  </div>);
}

type SideName = 'top' | 'bottom' | 'left' | 'right';
export function Popover({anchor, onClose, align = 'start', side = 'bottom', className = '', children, label, role = 'dialog'}: Closing & {
  anchor: HTMLElement; align?: 'start'|'center'|'end'; side?: SideName; label?: string; role?: string;
}) {
  const ref = useLayer(onClose, false, anchor);
  useLayoutEffect(() => {
    const el = ref.current;
    const frame = el?.parentElement;
    if (!el || !frame) {return;}
    const place = () => {
      if (!anchor.isConnected) {return;}
      alignToAnchor(el,anchor,side+'-'+align,8);
    };
    place();
    const observer = new ResizeObserver(place);
    for (const target of [frame, el, anchor]) {observer.observe(target);}
    const scroll = (e:Event) => { if (isElement(e.target) && e.target.contains(anchor)) {place();} };
    document.addEventListener('scroll', scroll, true);
    return () => { observer.disconnect(); document.removeEventListener('scroll', scroll, true); };
  },[anchor,align,side,ref]);
  return portal('.kb-app', <div ref={ref} className={('pop '+className).trim()} role={role} aria-label={label} >{children}</div>);
}

export function Toast() {
  const notice = useNotice();
  useEffect(() => () => clearToast(),[]);
  if (!notice) {return null;}
  const {message,tone,action} = notice;
  return <div className="toast" role={tone === 'error' ? 'alert' : 'status'}>
    {tone !== 'info' && <Icon name={tone === 'error' ? 'circle-alert' : action?.icon ?? 'check'}/>}
    <span>{message}</span>
    {action && <button type="button" onClick={() => {
      clearToast();
      void Promise.resolve().then(action.onClick).catch(report);
    }}>{action.label}</button>}
  </div>;
}

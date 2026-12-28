import { isDom, isNode } from '../../lib/isDom';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { copyToClipboard } from '../../lib/clipboard';
import type { KbAnchor, KbQuote } from '../../api/kb/types.gen';
import { useServices } from '../state/context';
import { Icon } from './Icon';
import { useCopied } from './useCopied';


/**
 * Shared text selection → "Ask / Add to question / Copy" (decision 21, item 3). Any element that
 * carries `quoteAttrs(...)` is quotable: an answer in chat, a wiki block, a material fragment (U3
 * marks its own). A selection that stays inside one such element becomes a quote token in the
 * message field (decision 23). A quote from chat is the AI's answer: context, never evidence.
 */
export type QuoteSource = Omit<KbQuote, 'text'>;

const MAX_QUOTE = 4000;

interface QuoteAttrs {
  'data-quote-source': QuoteSource['source'];
  'data-quote-id': string;
  'data-quote-block'?: string;
  'data-quote-seg'?: string;
  'data-quote-message'?: string;
}

/** Data attributes that make an element quotable. */
export function quoteAttrs(q: QuoteSource): QuoteAttrs {
  const out: QuoteAttrs = { 'data-quote-source': q.source, 'data-quote-id': q.id };
  if (q.block_id) {
    out['data-quote-block'] = q.block_id;
  }
  if (q.seg !== undefined && q.seg !== null) {
    out['data-quote-seg'] = String(q.seg);
  }
  if (q.message_id) {
    out['data-quote-message'] = q.message_id;
  }
  return out;
}

function regionOf(node: Node | null): HTMLElement | null {
  const el = isDom(node, HTMLElement) ? node : node?.parentElement ?? null;
  return el?.closest<HTMLElement>('[data-quote-source]') ?? null;
}

/** The quote the current selection makes, or null (empty, or spanning two places). */
export function readSelectionQuote(selection: Selection | null): KbQuote | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const text = selection.toString().replaceAll(/\s+/g, ' ').trim();
  if (!text) {
    return null;
  }
  const a = regionOf(selection.anchorNode);
  const b = regionOf(selection.focusNode);
  if (!a || a !== b) {
    return null;
  }
  const d = a.dataset;
  const source = d.quoteSource;
  if (source !== 'page' && source !== 'material' && source !== 'chat') {
    return null;
  }
  return {
    source,
    id: d.quoteId ?? '',
    block_id: d.quoteBlock ?? null,
    seg: d.quoteSeg !== undefined ? Number(d.quoteSeg) : null,
    message_id: d.quoteMessage ?? null,
    text: text.slice(0, MAX_QUOTE),
  };
}

function selectionAnchor(range: Range) {
  const region = regionOf(range.startContainer)?.querySelector<HTMLElement>('[data-annotate]');
  if (!region?.dataset.annotate || !region.contains(range.startContainer) || !region.contains(range.endContainer)) { return null; }
  const prefix = document.createRange();
  prefix.selectNodeContents(region);
  prefix.setEnd(range.startContainer, range.startOffset);
  const quote = range.toString();
  // Python indexes annotations by Unicode code point, including surrogate pairs as one.
  const start = Array.from(prefix.toString()).length;
  const anchor: KbAnchor = { fragment_id: region.dataset.annotate, page: Number(region.dataset.page) || null,
    quote, start, end: start + Array.from(quote).length };
  return { region, anchor };
}

export function SelectionToolbar() {
  const { composer, ui, prefs } = useServices();
  const [state, setState] = useState<{ quote: KbQuote; source: HTMLButtonElement | null; left: number; top: number; mark: ReturnType<typeof selectionAnchor> } | null>(null);
  const [copied, setCopied] = useCopied();
  const barRef = useRef<HTMLDivElement | null>(null);

  const update = useCallback(() => {
    const selection = window.getSelection();
    const quote = readSelectionQuote(selection);
    if (!quote || !selection) { setState(null); return; }
    const range = selection.getRangeAt(0);
    const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : { left: 0, top: 0, width: 0, bottom: 0 };
    const mark = selectionAnchor(range);
    const paper = mark?.region.closest<HTMLElement>('.r50b,.r50p');
    if (mark && paper && paper.dataset.tool !== 'select') {
      const { tool, colour } = paper.dataset;
      const color = colour === 'green' || colour === 'violet' || colour === 'rose' || colour === 'grey' ? colour : 'blue';
      mark.region.dispatchEvent(new CustomEvent('skaz-annotate', { bubbles: true,
        detail: { anchor: mark.anchor, style: tool === 'ul' ? 'underline' : 'highlight', color } }));
      setState(null);
      return;
    }
    const paragraph = selection.anchorNode?.parentElement?.closest('p,li');
    const source = paragraph?.querySelector<HTMLButtonElement>('button[data-source]') ?? null;
    const width = Math.min(window.innerWidth - 16, quote.source === 'chat' || mark ? 450 : 260);
    const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8);
    const top = rect.top > 48 ? rect.top - 40 : rect.bottom + 8;
    setState({ quote, left: Math.max(6, left), top, mark, source });
    setCopied(false);
  }, [setCopied]);

  useEffect(() => {
    const onUp = (event: Event) => {
      const { target } = event;
      if (isNode(target) && barRef.current?.contains(target)) {
        return;
      }
      // After the browser has settled the selection.
      window.setTimeout(update, 0);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setState(null);
      }
      else if (event.shiftKey || event.key.startsWith('Arrow')) {
        window.setTimeout(update, 0);
      }
    };
    const hide = () => setState(null);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('keyup', onKey);
    document.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('keyup', onKey);
      document.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [update]);

  if (!state) {
    return null;
  }
  const { quote, mark } = state;
  const done = () => { window.getSelection()?.removeAllRanges(); setState(null); };
  return createPortal(
    <div ref={barRef} className="kb-selbar" role="toolbar" aria-label="Selected text" style={{ left: state.left, top: state.top }}
      onMouseDown={(e) => e.preventDefault()}>
      {quote.source === 'chat' && <>
        <button type="button" className="kb-selbar__btn" onClick={() => {
          composer.getState().push([{ kind: 'quote', quote, pin: { source: state.source } }], { focus: true });
          done();
        }}>Focus on this</button>
        {state.source && <button type="button" className="kb-selbar__btn" onClick={() => {
          done();
          state.source?.click();
        }}>Where from?</button>}
      </>}
      {mark && (['highlight', 'underline'] as const).map((style) => (
        <button type="button" key={style} className="kb-selbar__btn" onClick={() => {
          mark.region.dispatchEvent(new CustomEvent('skaz-annotate', { bubbles: true, detail: { anchor: mark.anchor, style, color: 'blue' } }));
          done();
        }}>{style === 'highlight' ? 'Highlight' : 'Underline'}</button>
      ))}
      <button type="button" className="kb-selbar__btn" onClick={() => {
        if (mark) {
          prefs.getState().set({ section: 'chats' });
          ui.getState().showCenter('chat');
          if (ui.getState().docExpanded) { ui.getState().toggleDocExpanded(); }
        }
        composer.getState().push([{ kind: 'quote', quote }], { focus: true }); done();
      }}>
        <Icon name="askAgent" size={14} />Ask
      </button>
      <button type="button" className="kb-selbar__btn" onClick={() => { composer.getState().push([{ kind: 'quote', quote }], { focus: false }); done(); }}>
        <Icon name="quote" size={14} />Add to question
      </button>
      <button type="button" className="kb-selbar__btn" onClick={() => {
        const page = mark?.anchor.page;
        void copyToClipboard(quote.text + (page ? ' (p. ' + page + ')' : '')).then(setCopied);
      }}>
        <Icon name={copied ? 'check' : 'copy'} size={14} />{copied ? 'Copied' : 'Copy'}
      </button>
    </div>,
    document.body,
  );
}

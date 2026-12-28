import { AnimalLoader } from '../shared/AnimalLoader';
import { COLORS, selectionButtons, textInside } from './r053.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { get, Icon, invalidate, Popover, report, send, toast, useData } from '../core';
import type { KbAnchor, KbAnnotation, KbAnnotationCreate, KbAnnotationPatch, KbAnnotations, KbFragment, KbMaterial } from '../types';
import { ask } from './Reader';
import { copy, elementOf, materialPath } from './data';

export type Tool = 'select' | 'hl' | 'ul' | 'note' | 'area';
type Color = KbAnnotation['color'];
export const colors: Array<Color> = COLORS.map(([c]) => c);
const name = (color: Color) => COLORS.find(([c]) => c === color)?.[1] ?? color;
type Popup = {
  anchors: Array<KbAnchor>; quote: string; pageLabel?: string; rect: DOMRect;
  draft?: boolean; saved?: KbAnnotation; operation?: string;
};
type Passages = Map<string, { fragment: KbFragment; page: number }>;
type Mark = KbAnnotationCreate & { id?: string };

export function PointMenu({ rect, close, children, label, className = 'r50-selw' }: {
  rect: DOMRect; close: () => void; children: ReactNode; label: string; className?: string;
}) {
  const [anchor, set] = useState<HTMLElement | null>(null);
  return <>
    {createPortal(<i ref={set} style={{ position:'fixed', left:rect.x + rect.width / 2, top:rect.y, height:rect.height, pointerEvents:'none' }} />, document.body)}
    {anchor && <Popover className={className} side="top" align="center" label={label} anchor={anchor} onClose={close}>{children}</Popover>}
  </>;
}

// One stored anchor belongs to one source fragment. Never save just the plain
// part of a mixed selection when a formula or a table has no exact text offsets.
function selectedAnchors(root: HTMLElement, range: Range, passages: Passages) {
  const anchors: Array<KbAnchor> = [];
  const host = range.commonAncestorContainer;
  const single = (elementOf(host) ?? host.parentElement)?.closest('.rdr-b');
  const blocks = single ? [single] : root.querySelectorAll('.rdr-b, .rdr-head, .r50p__sheet:empty');
  for (const block of blocks) {
    if (!range.intersectsNode(block)) {continue;}
    const el = block.querySelector<HTMLElement>('[data-fragment]');
    const fragment = el?.dataset.fragment && passages.get(el.dataset.fragment)?.fragment;
    if (!el || !fragment || el.dataset.rendered) {return [];}
    if (!range.intersectsNode(el)) {continue;}
    const part = range.cloneRange();
    if (!el.contains(range.startContainer)) {part.setStart(el, 0);}
    if (!el.contains(range.endContainer)) {part.setEnd(el, el.childNodes.length);}
    const quote = part.toString();
    if (!quote.trim()) {continue;}
    const prefix = document.createRange();
    prefix.selectNodeContents(el);
    prefix.setEnd(part.startContainer, part.startOffset);
    const before = prefix.toString();
    if (!fragment.text.startsWith(quote, before.length)) {return [];}
    // DOM offsets count UTF-16 code units, the Python anchors count Unicode code points.
    const start = Array.from(before).length;
    const end = start + Array.from(quote).length;
    anchors.push({ start, end, quote, page: fragment.page, fragment_id: fragment.id });
  }
  return anchors;
}

function selectedText(root: HTMLElement, passages: Passages): Popup | undefined {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) {return;}
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) {return;}
  const text = selection.toString().trim();
  if (!text) {return;}
  const anchors = selectedAnchors(root, range, passages);
  const first = anchors[0];
  const page = first && passages.get(first.fragment_id)?.page;
  const start = elementOf(range.startContainer) ?? range.startContainer.parentElement;
  return {
    anchors, operation: crypto.randomUUID(), quote: first ? anchors.map(a => a.quote).join('\n\n').trim() : text,
    pageLabel: page ? 'p. ' + page : start?.closest<HTMLElement>('[data-page]')?.dataset.page,
    rect: range.getClientRects()[0] ?? range.getBoundingClientRect(),
  };
}

function popupButtons(popup: Popup, color: Color) {
  const html = selectionButtons(popup.saved ? 'saved' : popup.draft ? 'draft' : 'selection', popup.saved?.color ?? color);
  // Keep the original reader50.js Copy and Ask buttons for rendered Markdown.
  return popup.anchors.length ? html : html.slice(html.indexOf('<button data-act="r50-copy"'));
}

export function markedText(f: KbFragment, marks?: Array<Mark>) {
  if (!marks?.length) {return f.text;}
  const points = Array.from(f.text);
  const valid = marks.filter(m => points.slice(m.anchor.start, m.anchor.end).join('') === m.anchor.quote);
  const cuts = [...new Set([0, ...valid.flatMap(m => [m.anchor.start, m.anchor.end]), points.length])].sort((a,b) => a - b);
  return cuts.slice(1).map((end, i) => {
    const start = cuts[i] ?? 0;
    const part = points.slice(start, end).join('');
    const mark = valid.filter(m => m.anchor.start <= start && m.anchor.end >= end).at(-1);
    return mark ? <mark key={start} className={`r50-hl${mark.style === 'underline' ? ' r50-ul' : ''}${!mark.id ? ' is-draft' : ''}`}
      data-c={mark.color} data-annotation={mark.id} title={mark.comment ?? undefined}>{part}</mark> : part;
  });
}

type Sheet = { page: number; fragments: Array<KbFragment> };

export function useAnnotations(m: KbMaterial, showPanel: () => void, sheets: Array<Sheet>) {
  const passages = useMemo(() => {
    const byId: Passages = new Map();
    for (const sheet of sheets) {
      for (const fragment of sheet.fragments) {byId.set(fragment.id, {fragment, page: sheet.page});}
    }
    return byId;
  }, [sheets]);
  const path = materialPath(m.id) + '/annotations';
  const cacheKey = 'materials:annotations:' + m.id;
  const { data, error, loading, reload } = useData(cacheKey, () => get<KbAnnotations>(path));
  const [tool, setTool] = useState<Tool>('hl');
  const [color, setColor] = useState<Color>('blue');
  const [palette, setPalette] = useState<HTMLElement>();
  const [popup, setPopup] = useState<Popup>();
  const [editing, setEditing] = useState<string>();
  const [draftColor, setDraftColor] = useState(color);
  const pending = useRef(false);
  const areaOperation = useRef<{area:HTMLElement; id:string}>();
  const batch = useCallback((operation:string, parts:Array<KbAnnotationCreate>) =>
    send<KbAnnotations>('POST', path + '/batch', {operation, version:m.version, parts}),[m,path]);
  const all = data?.annotations ?? [];
  const byFragment = useMemo(() => {
    const map = new Map<string, Array<Mark>>();
    const put = (mark: Mark) => {
      const key = mark.anchor.fragment_id;
      const list = map.get(key) ?? [];
      list.push(mark); map.set(key, list);
    };
    data?.annotations.forEach(put);
    if (popup?.draft) {
      for (const anchor of popup.anchors) {put({ anchor, color: draftColor, style: tool === 'ul' ? 'underline' : 'highlight' });}
    }
    return map;
  }, [data, popup, draftColor, tool]);
  function close() { setPopup(undefined); }
  async function mutate(id: string, patch?: KbAnnotationPatch) {
    if (pending.current) {return;}
    pending.current = true;
    try {
      if (patch) {
        await send('PATCH', path + '/' + encodeURIComponent(id), patch);
      } else {
        const endpoint = '/kb/paper/materials/' + encodeURIComponent(m.id) + '/annotations/' + encodeURIComponent(id);
        await send<KbAnnotation>('DELETE', endpoint);
        toast('Highlight deleted', 'ok', { icon:'trash-2', label:'Undo', onClick: () => {
          void send<KbAnnotation>('POST', endpoint + '/restore').then(() => invalidate(cacheKey)).catch(report);
        } });
      }
      invalidate(cacheKey); close(); setEditing(undefined);
    } catch (error_) { report(error_); }
    finally { pending.current = false; }
  }
  // Plain text has no native page image. Keep selected words against the real passage IDs.
  async function saveArea(root: HTMLElement, area: HTMLElement) {
    if (pending.current) {return false;}
    const anchors: Array<KbAnchor> = [];
    for (const element of root.querySelectorAll<HTMLElement>('[data-fragment]')) {
      const fragment = element.dataset.fragment && passages.get(element.dataset.fragment)?.fragment;
      if (!fragment) {continue;}
      if (element.dataset.rendered) {
        if (textInside(element, area).trim()) {toast('Select plain text to save a highlight.'); return false;}
        continue;
      }
      const prefix = document.createRange();
      prefix.selectNodeContents(element);
      let first = -1, last = -1;
      const add = () => {
        if (first < 0) {return;}
        anchors.push({fragment_id:fragment.id, page:fragment.page, quote:fragment.text.slice(first,last),
          start:Array.from(fragment.text.slice(0,first)).length, end:Array.from(fragment.text.slice(0,last)).length});
      };
      textInside(element, area, word => {
        prefix.setEnd(word.startContainer,word.startOffset);
        const position = prefix.toString().length;
        if (last < 0 || fragment.text.slice(last,position).trim()) {
          add();
          first = position;
        }
        last = position + word.toString().length;
      });
      add();
    }
    if (!anchors.length) {toast('There is no text in this area'); return false;}
    pending.current = true;
    try {
      if (areaOperation.current?.area !== area) {areaOperation.current = {area,id:crypto.randomUUID()};}
      await batch(areaOperation.current.id, anchors.map(anchor => ({anchor, color, style:'highlight'})));
      areaOperation.current = undefined;
      showPanel(); toast('Highlighted the text in this area', 'ok');
      return true;
    } catch (error_) { report(error_); return false; }
    finally { reload(); pending.current = false; }
  }
  const keep = useCallback(async (markColor: Color, style: Mark['style'], comment = false) => {
    if (!popup?.anchors.length || pending.current) {return;}
    pending.current = true;
    let first: string | undefined;
    try {
      const created = await batch(popup.operation ?? crypto.randomUUID(),
        popup.anchors.map(anchor => ({anchor, color:markColor, style})));
      first = created.annotations[0]?.id;
      if (comment && first) {showPanel(); setEditing(first);}
    } catch (error_) { report(error_); }
    finally {
      // A retry after a partial save must not duplicate the already saved marks.
      if (first) {
        window.getSelection()?.removeAllRanges();
        close(); invalidate(cacheKey);
      }
      pending.current = false;
    }
  }, [popup, batch, cacheKey, showPanel]);
  useEffect(() => {
    if (!popup?.draft) {return;}
    function enter(e: KeyboardEvent) {
      if (e.key === 'Enter' && !elementOf(e.target)?.closest('button')) {
        e.preventDefault(); void keep(draftColor, tool === 'ul' ? 'underline' : 'highlight');
      }
    }
    document.addEventListener('keydown', enter);
    return () => document.removeEventListener('keydown', enter);
  }, [popup, draftColor, tool, keep]);
  function selection(root: HTMLElement) {
    if (tool === 'area') {return;}
    const value = selectedText(root, passages);
    if (!value) {return;}
    const draft = value.anchors.length > 0 && (tool === 'hl' || tool === 'ul');
    if (draft) {window.getSelection()?.removeAllRanges();}
    setDraftColor(color); setPopup({ ...value, draft });
  }
  function click(e: MouseEvent) {
    if (popup?.draft || !window.getSelection()?.isCollapsed) {return;}
    const mark = elementOf(e.target)?.closest<HTMLElement>('[data-annotation]');
    const saved = mark && all.find(a => a.id === mark.dataset.annotation);
    if (mark && saved) {setPopup({ saved, anchors: [saved.anchor], quote: saved.anchor.quote, rect: mark.getBoundingClientRect() });}
  }
  const saved = popup?.saved;
  const label = saved ? 'Highlight' : popup?.draft ? 'New highlight' : 'Selection';
  const overlays = <>
    {palette && <Popover anchor={palette} className="r50-colw" onClose={() => setPalette(undefined)}>
      <div className="r50-cols" role="radiogroup" aria-label="Colour">
        {colors.map(c => <button type="button" key={c} role="radio" aria-checked={color === c} onClick={() => { setColor(c); setPalette(undefined); }}>
          <i className="r50-dot" data-c={c} />{name(c)}</button>)}
      </div>
    </Popover>}
    {popup && <PointMenu rect={popup.rect} label={label} close={close}>
      <div className={`r50-sel${saved ? ' r51-hlm' : popup.draft ? ' r51-draft' : ''}`} role="toolbar" aria-label={label}
        onMouseDown={e => e.preventDefault()}
        dangerouslySetInnerHTML={{__html: popupButtons(popup, draftColor)}}
        onClick={e => {
          const btn = elementOf(e.target)?.closest('button');
          const tint = colors.find(c => c === btn?.dataset.c);
          switch (btn?.dataset.act) {
            case undefined: break;
            case 'r51-dc': if (tint) {setDraftColor(tint);} break;
            case 'r51-keep': void keep(draftColor, tool === 'ul' ? 'underline' : 'highlight'); break;
            case 'r51-drop': close(); break;
            case 'r51-recolor': if (tint && saved) {void mutate(saved.id, { color:tint });} break;
            case 'r51-cmt': if (saved) {showPanel(); setEditing(saved.id); close();} break;
            case 'r51-ask-hl': case 'r50-ask-sel': ask(m, popup.quote, {
              kind:'text', page:popup.anchors[0]?.page ?? (Number(popup.pageLabel?.replace(/^p\. /,'')) || undefined),
              ranges:popup.anchors.map(({fragment_id,start,end,page}) => ({fragment_id,start,end,page})),
            }); break;
            case 'r51-del': if (saved) {void mutate(saved.id);} break;
            case 'r50-hl': if (tint) {void keep(tint,'highlight');} break;
            case 'r50-ul': void keep(color, 'underline'); break;
            case 'r50-note': void keep(color, 'highlight', true); break;
            case 'r50-copy':
              void copy(popup.quote + (popup.pageLabel ? ' · ' + popup.pageLabel : ''));
              close(); break;
          }
        }} />
    </PointMenu>}
  </>;
  return { all, passages, byFragment, tool, setTool, color, palette, setPalette, overlays, selection, click, mutate, saveArea, editing, setEditing, error, loading };
}

function attached(a: KbAnnotation, passages:Passages) {
  const {fragment_id, page, start, end, quote} = a.anchor;
  const f = passages.get(fragment_id)?.fragment;
  return f?.page === page && Array.from(f.text).slice(start,end).join('') === quote;
}

export function AnnotationList({ marks, jump, filter, setFilter }: {
  marks: ReturnType<typeof useAnnotations>; jump: (key: string) => void; filter?: Color; setFilter: (color?: Color) => void;
}) {
  const shown = marks.all.filter(m => !filter || m.color === filter);
  return <>
    <div className="r50p__filter">{colors.map(c => <button type="button" className="r50-dot" key={c} data-c={c} aria-label={`Only ${c}`}
      aria-pressed={filter === c} onClick={() => setFilter(filter === c ? undefined : c)} />)}
      <span className="r50p__count tnum">{marks.all.length}</span></div>
    <div className="r50p__anns">{shown.map(a => <article key={a.id} className="r50p__ann" data-c={a.color}>
      {!attached(a, marks.passages) && <p role="status">The original text changed. This highlight could not be located.</p>}
      <header><i aria-hidden /><span className="tnum">Page {a.anchor.page ?? marks.passages.get(a.anchor.fragment_id)?.page ?? '—'}</span>
        <button type="button" className="r50-ib sm r51-del" aria-label="Delete this highlight" onClick={() => void marks.mutate(a.id)}><Icon name="trash-2" /></button>
        <button type="button" className="r50-ib sm" aria-label="Show in the text" disabled={!attached(a,marks.passages)} onClick={() => jump(a.anchor.fragment_id)}><Icon name="arrow-right" /></button>
      </header><blockquote>{a.anchor.quote}</blockquote>
      {marks.editing === a.id ? <form onSubmit={e => { e.preventDefault(); void marks.mutate(a.id, {comment: String(new FormData(e.currentTarget).get('comment') || '').trim() || null}); }}>
        <textarea name="comment" className="w51-note__ed" aria-label="Comment" autoFocus defaultValue={a.comment ?? ''} rows={3}
          onKeyDown={e => {
            if (e.key === 'Escape') {marks.setEditing(undefined);}
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {e.currentTarget.form?.requestSubmit();}
          }} />
        <button type="button" className="btn ghost sm" onClick={() => marks.setEditing(undefined)}>Cancel</button><button type="submit" className="btn fill sm">Save</button>
      </form> : <p className={a.comment ? '' : 'r50-add'}><button type="button" onClick={() => marks.setEditing(a.id)}>{a.comment || 'Add a comment…'}</button></p>}
    </article>)}
      {marks.loading ? <AnimalLoader size="panel" label="Loading highlights…"/> : !shown.length && <p className="r50-none">{marks.error?.message ?? 'Select text with the highlighter to add the first one.'}</p>}
    </div>
  </>;
}

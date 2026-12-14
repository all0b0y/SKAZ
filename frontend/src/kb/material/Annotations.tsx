import { PaperIcon } from '../paper/Icon';
import { createContext, useContext, useEffect, useState, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import type { KbAnnotation, KbAnchor, KbAnnotationCreate, KbFragment, KbMaterial } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useLoad } from '../document/useLoad';
import { useServices } from '../state/context';
import { Button, IconButton } from '../ui';
import { copyToClipboard } from '../../lib/clipboard';

declare global {
  interface HTMLElementEventMap {
    'skaz-annotate': CustomEvent<KbAnnotationCreate>;
  }
}

type Draft = KbAnnotationCreate & { id?: string };
type Color = Draft['color'];
const colors: Array<Color> = ['blue', 'green', 'violet', 'rose', 'grey'];

export function useAnnotations(material: KbMaterial | null, body: RefObject<HTMLDivElement>) {
  const { client, composer, ui, prefs } = useServices();
  const path = { material_id: material?.id ?? '' };
  const { state, set, reload } = useLoad(material?.id ?? null,
    () => client.call('GET /kb/materials/{material_id}/annotations', { path }));
  const [draft, edit] = useState<Draft | null>(null);
  const [deleted, undo] = useState<KbAnnotation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const marks = state.value?.annotations ?? [];

  useEffect(() => {
    const root = body.current;
    if (!material || !root) { return; }
    const start = (event: CustomEvent<KbAnnotationCreate>) => edit(event.detail);
    root.addEventListener('skaz-annotate', start);
    return () => root.removeEventListener('skaz-annotate', start);
  }, [body, material]);

  async function save(item: Draft, action: 'remove' | 'save' | 'undo') {
    if (busy || !state.value) { return; }
    setBusy(true);
    setError('');
    const values = { style: item.style, color: item.color, comment: item.comment?.trim() || null };
    try {
      if (item.id && action === 'remove') {
        const result = await client.call('DELETE /kb/materials/{material_id}/annotations/{annotation_id}',
          { path: { ...path, annotation_id: item.id } });
        undo(result);
        set({ annotations: marks.filter((m) => m.id !== item.id) });
      } else if (item.id && action === 'save') {
        const result = await client.call('PATCH /kb/materials/{material_id}/annotations/{annotation_id}',
          { path: { ...path, annotation_id: item.id }, body: values });
        set({ annotations: marks.map((m) => m.id === item.id ? result : m) });
      } else {
        const result = await client.call('POST /kb/materials/{material_id}/annotations',
          { path, body: { ...values, anchor: item.anchor } });
        set({ annotations: [...marks, result] });
        if (action === 'undo') { undo(null); }
      }
      edit(null);
      window.getSelection()?.removeAllRanges();
    } catch (error_) { setError(errorText(error_)); }
    finally { setBusy(false); }
  }

  function ask(anchor: KbAnchor) {
    if (!material) { return; }
    const seg = material.fragments.find((f) => f.id === anchor.fragment_id)?.seg;
    prefs.getState().set({ section: 'chats' });
    ui.getState().showCenter('chat');
    if (ui.getState().docExpanded) { ui.getState().toggleDocExpanded(); }
    composer.getState().push([{ kind: 'quote', quote: { id: material.id, source: 'material', seg, text: anchor.quote } }], { focus: true });
    edit(null);
  }
  return { marks, draft, edit, deleted, undo, save, ask, busy, error, state, reload };
}

type Session = ReturnType<typeof useAnnotations>;
export const AnnotationContext = createContext<Session | null>(null);

export function MarkedText({ fragment, children }: { fragment: KbFragment; children: ReactNode }) {
  const session = useContext(AnnotationContext);
  if (!session) { return children; }
  const { marks, draft, edit } = session;
  const all = draft ? [...marks.filter((m) => m.id !== draft.id), draft] : marks;
  const onFragment = all.filter((m) => m.anchor.fragment_id === fragment.id);
  const chars = onFragment.length ? Array.from(fragment.text) : [];
  const found = onFragment.filter(({ anchor }) => chars.slice(anchor.start, anchor.end).join('') === anchor.quote);
  const cuts = [...new Set([0, chars.length, ...found.flatMap((m) => [m.anchor.start, m.anchor.end])])].sort((a, b) => a - b);
  return <span data-annotate={fragment.id} data-page={fragment.page ?? undefined}>
    {!found.length ? children : cuts.slice(1).map((end, i) => {
      const start = cuts[i];
      if (start === undefined) { return null; }
      const text = chars.slice(start, end).join('');
      const mark = [...found].reverse().find((m) => m.anchor.start <= start && m.anchor.end >= end);
      return mark ? <mark className="kb-annotation" data-color={mark.color} data-style={mark.style}
        key={start} tabIndex={0} role="button" title={mark.comment || 'Edit highlight'}
        onClick={() => { if (window.getSelection()?.isCollapsed !== false) { edit(mark); } }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); edit(mark); } }}>{text}</mark> : text;
    })}
  </span>;
}

function Colors({ value, onChange }: { value: Color | null; onChange: (color: Color) => void }) {
  return <div className="r50p__filter">{colors.map((color) => (
    <button type="button" key={color} className="r50-dot" data-c={color} data-color={color} aria-label={color.charAt(0).toUpperCase() + color.slice(1)}
      aria-pressed={color === value} onClick={() => onChange(color)} />
  ))}</div>;
}

export function AnnotationList({ session, jump }: { session: Session; jump: (to: KbAnchor) => void }) {
  const [color, filter] = useState<Color | null>(null);
  const marks = session.marks.filter((m) => !color || color === m.color);
  return <>
    <Colors value={color} onChange={(c) => filter(c === color ? null : c)} />
    {marks.length === 0 && <p className="kb-muted">Select text to highlight or underline it.</p>}
    {marks.map((mark) => <div key={mark.id} className="r50p__ann" data-c={mark.color}>
      <header><i /><button type="button" onClick={() => jump(mark.anchor)}>{mark.anchor.page ? 'Page ' + mark.anchor.page : 'Show in the text'}</button>
      <IconButton icon="trash" size="sm" label="Delete this highlight" disabled={session.busy} onClick={() => void session.save(mark, 'remove')} /></header>
      <button type="button" onClick={() => session.edit(mark)}><blockquote>{mark.anchor.quote}</blockquote><p>{mark.comment || "Add a comment…"}</p></button>
    </div>)}
  </>;
}

export function AnnotationEditor({ session }: { session: Session }) {
  const { draft, edit, state, deleted, busy, save, error } = session;
  const [copied, setCopied] = useState<Draft | null>(null);
  const anchor = useRef<DOMRect>();
  const toolbar = useRef<HTMLDivElement>(null);
  const range = window.getSelection?.();
  if (draft && !draft.id && range?.rangeCount && !range.isCollapsed) {
    anchor.current = range.getRangeAt(0).getBoundingClientRect?.();
  }
  useEffect(() => {
    if (!draft || draft.id || !toolbar.current) { return; }
    const cancel = () => { edit(null); window.getSelection()?.removeAllRanges(); };
    const outside = (e: PointerEvent) => { if (!toolbar.current?.contains(e.target as Node)) { cancel(); } };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); cancel(); }
      if (e.key === 'Enter' && !busy && state.value) { e.preventDefault(); void save(draft, 'save'); }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', key, true); };
  }, [draft, busy, edit, state, save]);
  const box = anchor.current;
  if (draft && !draft.id && box && document.querySelector('.paper-reader .rdr:not([data-tool=note])') && !error) {
    return <div role="toolbar" aria-label="New highlight" ref={toolbar} className="pop r50-sel r51-draft"
      onMouseDown={e => e.preventDefault()} style={{ position:'fixed', top: Math.max(4, box.top - 48), left: Math.min(innerWidth-270, Math.max(8,box.left + box.width/2-125)) }}>
      {colors.map(c => <button key={c} className="r50-dot" data-c={c} aria-label={c} aria-pressed={draft.color === c}
        onClick={() => edit({ ...draft, color:c })} />)}
      <span className="r50-sel__sep" />
      <button className="r51-keep" disabled={busy || !state.value} onClick={() => void save(draft,'save')}><PaperIcon name="check" />Keep</button>
      <button aria-label="Discard highlight" onClick={() => { edit(null); window.getSelection()?.removeAllRanges(); }}><PaperIcon name="x" /></button>
    </div>;
  }
  if (!draft && !deleted && !error && state.load !== 'error') { return null; }
  return <div className="kb-annotation-pop">
    {draft && <form aria-label="Edit annotation" onSubmit={(e) => { e.preventDefault(); void save(draft, 'save'); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); edit(null); } }}>
      <div className="kb-annotation-options">
        {(['highlight', 'underline'] as const).map((style) => <Button key={style} size="sm" type="button"
          variant={draft.style === style ? 'outline' : 'quiet'} aria-pressed={draft.style === style}
          onClick={() => edit({ ...draft, style })}>{style === 'highlight' ? 'Highlight' : 'Underline'}</Button>)}
        <Colors value={draft.color} onChange={(color) => edit({ ...draft, color })} />
      </div>
      <q>{draft.anchor.quote}</q>
      <input type="text" aria-label="Comment" placeholder="Add a comment…" value={draft.comment ?? ''}
        onChange={(e) => edit({ ...draft, comment: e.currentTarget.value })} />
      <div className="kb-annotation-options">
        <Button size="sm" variant="fill" type="submit" disabled={busy || !state.value}>Keep</Button>
        <Button size="sm" variant="quiet" onClick={() => edit(null)}>Don&apos;t keep</Button>
        {draft.id && <>
          <IconButton icon="chats" label="Ask about it" onClick={() => session.ask(draft.anchor)} />
          <IconButton icon={copied === draft ? 'check' : 'copy'} label="Copy" onClick={() => {
            const page = draft.anchor.page;
            void copyToClipboard(draft.anchor.quote + (page ? ' (p. ' + page + ')' : '')).then((ok) => setCopied(ok ? draft : null));
          }} />
          <IconButton icon="trash" label="Delete highlight" disabled={busy} onClick={() => void save(draft, 'remove')} />
        </>}
      </div>
    </form>}
    {deleted && !draft && <div role="status">Highlight deleted
      <Button size="sm" variant="quiet" disabled={busy} onClick={() => void save(deleted, 'undo')}>Undo</Button>
      <IconButton label="Dismiss" icon="close" onClick={() => session.undo(null)} />
    </div>}
    {error && <p role="alert">{error}</p>}
    {state.load === 'error' && <p role="alert">{state.error} <Button onClick={session.reload}>Try again</Button></p>}
  </div>;
}

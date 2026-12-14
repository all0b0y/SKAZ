import { useRef, useState } from 'react';
import type { PointerEvent, ReactNode } from 'react';
import type { KbClipArea, KbClipRect, KbMaterial } from '../../api/kb/types.gen';
import { copyToClipboard } from '../../lib/clipboard';
import { useServices } from '../state/context';
import { useLoad } from '../document/useLoad';
import { Button, IconButton, Popover } from '../ui';
import { useAskClip, useClips } from './useClips';
import './clips.css';

export type AreaRegion = { text: string; rect: KbClipRect };
interface ClipAreaProps {
  material: Pick<KbMaterial, 'id' | 'title'>;
  children: ReactNode;
  page?: number | null;
  slide?: number | null;
  regions?: ReadonlyArray<AreaRegion>;
  rotation?: number;
  onSaved?: () => void;
}

function rotate(box: KbClipRect, degrees: number) {
  let { x, y, w, h } = box;
  const turns = ((degrees / 90) % 4 + 4) % 4;
  for (let i = 0; i < turns; i++) {
    [x, y, w, h] = [Math.max(0, 1 - y - h), x, h, w];
  }
  return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
}

function textIn(box: KbClipRect, regions: ReadonlyArray<AreaRegion>) {
  return regions.flatMap(({ rect, text }) => {
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    return cx >= box.x && cy >= box.y && cx <= box.x + box.w && cy <= box.y + box.h ? [text] : [];
  }).join(' ');
}

/** Keep the selection in source coordinates. The on-screen rectangle follows zoom and rotation. */
export function ClipArea(props: ClipAreaProps) {
  return <AreaSurface key={[props.material.id, props.page, props.slide].join(':')} {...props} />;
}

export function useRegions(id: string, active: boolean, page?: number) {
  const { client } = useServices();
  return useLoad(active ? id + '/' + (page ?? '') : null, () =>
    client.call('GET /kb/materials/{material_id}/text-regions', { path: { material_id: id }, query: page ? { page } : {} }));
}

function AreaSurface({ material, children, regions, page = null, slide = null, rotation = 0, onSaved }: ClipAreaProps) {
  const clips = useClips(material.id);
  const ask = useAskClip(material);
  const { ui } = useServices();
  const [enabled, setEnabled] = useState(false);
  const [selection, select] = useState<KbClipRect | null>(null);
  const [open, setOpen] = useState(false);
  const origin = useRef<{ x: number; y: number; id: number } | null>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const close = () => { select(null); setOpen(false); origin.current = null; };
  const visual = selection && rotate(selection, rotation);
  const location = page ? 'Page ' + page : slide ? 'Slide ' + slide : 'Picture';
  const loaded = useRegions(material.id, enabled && !regions, page ?? slide ?? undefined);
  const reading = !regions && loaded.state.load === 'loading';
  const text = selection ? textIn(selection, regions ?? loaded.state.value?.regions ?? []) : '';
  async function copyText() {
    const message = !text ? 'There is no text in this area' : await copyToClipboard(text) ? 'Copied' : 'Couldn’t copy the text.';
    ui.getState().showToast({ text: message });
  }
  const saved = clips.items.filter((item): item is typeof item & { target: KbClipArea } =>
    item.target.kind === 'area' && item.target.page === page && item.target.slide === slide);

  async function save() {
    if (!selection) { return; }
    const title = text.trim().slice(0, 80) || location + ' · Area';
    if (await clips.save({ title, target: { kind: 'area', page, slide, rect: selection } })) {
      close();
      onSaved?.();
    }
  }
  function update(e: PointerEvent<HTMLDivElement>, done = false) {
    const start = origin.current;
    if (!start || start.id !== e.pointerId) { return; }
    const frame = e.currentTarget.getBoundingClientRect();
    const x = Math.min(frame.width, Math.max(0, e.clientX - frame.left));
    const y = Math.min(frame.height, Math.max(0, e.clientY - frame.top));
    const w = Math.abs(x - start.x);
    const h = Math.abs(y - start.y);
    if (done && (w < 10 || h < 10)) { close(); return; }
    select(rotate({ x: Math.min(x, start.x) / frame.width, y: Math.min(y, start.y) / frame.height,
      w: w / frame.width, h: h / frame.height }, -rotation));
    if (done) { origin.current = null; setOpen(true); }
  }

  return <div className="kb-area">
    <div className="kb-area__tools">
      <Button size="sm" aria-pressed={enabled} onClick={() => { close(); setEnabled(!enabled); }}>Select an area</Button>
      {enabled && <span className="kb-muted">Drag over the part you want to keep.</span>}
      {enabled && !regions && loaded.state.load === 'error' && <span role="alert">{loaded.state.error}</span>}
    </div>
    <div className="kb-area__picture">
      {children}
      {enabled && <div className="kb-area__layer" onPointerDown={(e) => {
        if (e.button !== 0 || clips.busy) { return; }
        e.preventDefault();
        e.stopPropagation();
        close();
        const frame = e.currentTarget.getBoundingClientRect();
        origin.current = { id: e.pointerId, x: e.clientX - frame.left, y: e.clientY - frame.top };
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }} onPointerMove={(e) => update(e)} onPointerUp={(e) => update(e, true)} onPointerCancel={close} />}
      {visual && <div ref={anchor} className="kb-area__box" style={{ left: visual.x * 100 + '%', top: visual.y * 100 + '%',
        width: visual.w * 100 + '%', height: visual.h * 100 + '%' }} />}
    </div>
    <Popover anchorRef={anchor} open={open} onClose={close} label="Area" scope="window" width={305}>
      <div className="kb-area__tools">
        <Button size="sm" variant="fill" busy={clips.busy} disabled={clips.busy} onClick={() => void save()}>Save fragment</Button>
        <Button size="sm" disabled={reading} onClick={() => {
          if (selection) {
            const { x, y, w, h } = selection;
            const coords = [x, y, x + w, y + h].map((value) => Math.round(value * 100) + '%');
            ask(text, undefined, location + ' · Area from ' + coords.slice(0, 2).join(', ') + ' to ' + coords.slice(2).join(', '));
          }
          close();
        }}>Ask</Button>
        <IconButton size="sm" icon="copy" label="Copy the text in it" disabled={reading} onClick={() => void copyText()} />
        <IconButton size="sm" icon="close" label="Clear the area" onClick={close} />
      </div>
    </Popover>
    {saved.map((item) => <div key={item.id} className="kb-area__tools">
      <Button variant="quiet" size="sm" onClick={() => {
        setEnabled(true); select(item.target.rect); setOpen(true);
      }}>{item.title}</Button>
      <IconButton size="sm" icon="trash" label={'Delete ' + item.title} disabled={clips.busy}
        onClick={() => void clips.remove(item)} />
    </div>)}
    {clips.error && <p role="alert">{clips.error} <Button size="sm" onClick={clips.reload}>Try again</Button></p>}
  </div>;
}

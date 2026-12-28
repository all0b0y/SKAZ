import { useRef, useState } from 'react';
import type { KbClip, KbClipMoment, KbMaterial } from '../../api/kb/types.gen';
import { SavedFramePreview } from '../chat/videoFrames041/SavedFramePreview';
import { formatTime } from '../library/materialMeta';
import { useServices } from '../state/context';
import { Button, IconButton, Modal } from '../ui';
import type { Clips } from './useClips';
import './clips.css';

export type Moment = KbClip & { target: KbClipMoment };

export function momentsOf(clips: Clips): Array<Moment> {
  return clips.items.filter((item): item is Moment => item.target.kind === 'moment')
    .sort((a, b) => a.target.start_ms - b.target.start_ms);
}

export type Draft = {
  a: number;
  b: number;
  title: string;
  resume: boolean;
  existing?: Moment;
};

export function newMoment(start: number, end: number, text: string, resume: boolean): Draft {
  const title = text.trim().replace(/^\w{1,6}:\s+/, '').split(/[.?!](?:\s|$)/)[0] ?? '';
  const short = title.length > 60 ? title.slice(0, 59).replace(/\s+\S*$/, '') + '…' : title;
  return { a: Math.max(0, start), b: end, title: short.charAt(0).toUpperCase() + short.slice(1) || 'Moment', resume };
}

const range = (a: number, b: number) => formatTime(a) + '–' + formatTime(b);

export function MomentEditor({ draft, clips, duration, stills, close }: {
  draft: Draft;
  clips: Clips;
  duration: number;
  stills: boolean;
  close: (saved: boolean) => void;
}) {
  const titleRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(draft.title);
  const [note, setNote] = useState(draft.existing?.note ?? '');
  const [a, setA] = useState(draft.a);
  const [b, setB] = useState(draft.b);
  const [keep, setKeep] = useState(stills);
  const [failed, setFailed] = useState(false);
  const minLength = Math.min(5000, duration);
  const disabled = clips.busy || !title.trim() || b <= a;
  async function save() {
    if (disabled) { return; }
    const changes = { title: title.trim(), note: note.trim() || null };
    const saved = draft.existing ? await clips.edit(draft.existing.id, changes)
      : await clips.save({ ...changes, keep_still: keep, target: { kind: 'moment', start_ms: a, end_ms: b } });
    if (saved) { close(true); } else { setFailed(true); }
  }
  return <Modal open onClose={() => { if (!clips.busy) { close(false); } }} title={draft.existing ? 'Edit moment' : 'Save a moment'}
    className="kb-modal--narrow" initialFocusRef={titleRef}>
    <form className="kb-modal__body kb-moment" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <strong>{range(a, b)}</strong>
      <label>Title<input ref={titleRef} value={title} required maxLength={240} onChange={(e) => setTitle(e.currentTarget.value)} /></label>
      {!draft.existing && <>
        <div className="kb-moment__range">
          <span>Starts</span>
          <IconButton icon="minus" label="Start 5 s earlier" disabled={a === 0} onClick={() => setA(Math.max(0, a - 5000))} />
          <time>{formatTime(a)}</time>
          <IconButton icon="plus" label="Start 5 s later" disabled={a >= b - minLength}
            onClick={() => setA(Math.min(b - minLength, a + 5000))} />
          <span>Ends</span>
          <IconButton icon="minus" label="End 5 s earlier" disabled={b <= a + minLength}
            onClick={() => setB(Math.max(a + minLength, b - 5000))} />
          <time>{formatTime(b)}</time>
          <IconButton icon="plus" label="End 5 s later" disabled={b >= duration}
            onClick={() => setB(Math.min(duration, b + 5000))} />
        </div>
        <label className="kb-moment__still">
          <input type="checkbox" checked={keep} disabled={!stills} onChange={(e) => setKeep(e.currentTarget.checked)} />
          {stills ? 'Keep a still of this frame' : 'No still. The moment opens the original at this time.'}
        </label>
      </>}
      <label>Note<textarea value={note} maxLength={10_000} rows={2} placeholder="Why this moment (optional)"
        onChange={(e) => setNote(e.currentTarget.value)} /></label>
      {failed && <p role="alert">{clips.error}</p>}
      <div className="kb-modal__foot">
        <Button disabled={clips.busy} onClick={() => close(false)}>Cancel</Button>
        <Button variant="fill" type="submit" busy={clips.busy} disabled={disabled}>Save moment</Button>
      </div>
    </form>
  </Modal>;
}

export function MomentList({ clips, moved, play, edit, remove }: {
  clips: Clips;
  moved: boolean;
  play: (queue: Array<Moment>) => void;
  edit: (item: Moment) => void;
  remove: (item: Moment) => void;
}) {
  const { client } = useServices();
  const moments = momentsOf(clips);
  return <div className="kb-player__lines">
    <Button size="sm" disabled={moved || !moments.length} onClick={() => play(moments)}>Replay moments</Button>
    {clips.error && <p role="alert">{clips.error} <Button size="sm" onClick={clips.reload}>Try again</Button></p>}
    {!clips.loading && !moments.length && !clips.error && <p className="kb-muted">Press M while it plays, or select lines in the transcript.</p>}
    {moments.map((item) => {
      const frame_id = item.still_frame_id;
      return <article key={item.id} className="kb-moment__card">
        <div className="kb-area__tools">
          <Button size="sm" variant="quiet" icon="play" aria-label={'Play ' + item.title} disabled={moved} onClick={() => play([item])}>
            {range(item.target.start_ms, item.target.end_ms)}
          </Button>
          <IconButton size="sm" icon="pencil" label={'Edit ' + item.title} onClick={() => edit(item)} />
          <IconButton size="sm" icon="trash" label={'Delete ' + item.title} disabled={clips.busy} onClick={() => remove(item)} />
        </div>
        <strong>{item.title}</strong>
        {frame_id && <SavedFramePreview frameId={frame_id} timestampMs={Number(frame_id.split('-')[1]) || item.target.start_ms}
          title={item.title} caption="Saved frame" load={() => client.call('GET /kb/materials/{material_id}/saved-frames/{frame_id}', {
            path: { material_id: item.material_id, frame_id },
          })} />}
        {item.text && <p>{item.text}</p>}
        {item.note && <p className="kb-muted">{item.note}</p>}
      </article>;
    })}
  </div>;
}

export function selectedSpeech(material: KbMaterial, selection: Selection | null, host: HTMLElement) {
  if (!selection || !selection.rangeCount || selection.isCollapsed || !host.contains(selection.anchorNode)
      || !host.contains(selection.focusNode)) { return null; }
  const range = selection.getRangeAt(0);
  const nodes = Array.from(host.querySelectorAll<HTMLElement>('[data-seg]')).filter((node) => range.intersectsNode(node));
  if (!nodes.length || nodes.some((node) => node.hasAttribute('data-excluded'))) { return null; }
  const first = material.fragments.find((line) => line.seg === Number(nodes[0]?.dataset.seg));
  const last = material.fragments.find((line) => line.seg === Number(nodes.at(-1)?.dataset.seg));
  if (!first || first.start_ms === null || !last?.end_ms) { return null; }
  return { seg: first.seg, a: first.start_ms, b: last.end_ms, text: selection.toString().trim() };
}

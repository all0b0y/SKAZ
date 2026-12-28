import { useState } from 'react';
import { Dialog, report, useLook } from '../core';
import { Face, Portrait } from '../shared/face/Face';
import { COLOURS, EYES, mainFace, SHAPES, tint } from '../shared/face/looks';
import type { FaceLook } from '../shared/face/looks';
import type { KbTopic } from '../types';
import { changeTopic } from './topics';

/** Shape, colour and eyes of the agent or of one topic's specialist. */
export function FaceDialog({ topic, look, close }: { topic?: KbTopic; look: FaceLook; close: () => void }) {
  const [draft, pick] = useState(look);
  const [busy, wait] = useState(false);
  const dark = useLook().theme === 'dark';
  async function save() {
    if (busy) {return;}
    wait(true);
    try {
      if (topic) {await changeTopic(topic.id, { face: draft });} else {mainFace.set(draft);}
      close();
    } catch (error) { report(error); wait(false); }
  }
  return <Dialog title={topic ? 'Character of «' + topic.title + '»' : 'Your agent’s character'} className="x-fcw" onClose={() => { if (!busy) {close();} }}>
    <div className="x-fcd">
      <div className="x-fcd__p"><Face look={draft} size={150}/></div>
      <div>
        <div className="x-lbl">Shape</div>
        <div className="x-fco" role="group" aria-label="Shape">{SHAPES.map(([shape, label]) => <button type="button" key={shape} aria-label={label} title={label} aria-pressed={draft.shape === shape}
          onClick={() => pick({ ...draft, shape })}><Portrait look={{ ...draft, shape }} size={34}/></button>)}</div>
        <div className="x-lbl">Colour</div>
        <div className="x-fco" role="group" aria-label="Colour">{COLOURS.map(([color, label]) => <button type="button" key={color} aria-label={label} title={label} aria-pressed={draft.color === color}
          onClick={() => pick({ ...draft, color })}><i style={{ background: tint(color, dark) }}/></button>)}</div>
        <div className="x-lbl">Eyes</div>
        <div className="x-fco" role="group" aria-label="Eyes">{EYES.map(([eyes, label]) => <button type="button" key={eyes} aria-label={label} title={label} aria-pressed={draft.eyes === eyes}
          onClick={() => pick({ ...draft, eyes })}><Portrait look={{ ...draft, eyes }} size={34}/></button>)}</div>
      </div>
    </div>
    <div className="dialog__foot"><button type="button" className="btn ghost" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="btn fill" disabled={busy} onClick={() => void save()}>Save</button></div>
  </Dialog>;
}

import { PaperIcon } from '../paper/Icon';
import { useReducedMotion } from '../ui/motionLevel';
import { useEffect, useState } from 'react';
import type { KbMaterial, KbNoteDraft } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useServices } from '../state/context';
import { Button, Modal } from '../ui';
import './readerNote.css';

export function ReaderNote({ material }: { material: KbMaterial }) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="btn line sm r51-mk" onClick={() => setOpen(true)}>Create note</button>
    {open && <Draft material={material} close={() => setOpen(false)} />}
  </>;
}

function Draft({ material, close }: { material: KbMaterial; close: () => void }) {
  const { ui, client } = useServices();
  const [draft, edit] = useState<KbNoteDraft | null>(null);
  const [error, report] = useState('');
  const still = useReducedMotion();
  const [partial, reveal] = useState('');
  const [saving, setSaving] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    let pending: number | undefined;
    let path: { material_id: string; draft_id: string } | undefined;
    function discard() {
      if (path) {
        void client.call('DELETE /kb/materials/{material_id}/note-drafts/{draft_id}', { path })
          .catch(() => ui.getState().showToast({ text: 'Couldn’t clear the temporary draft.', tone: 'problem' }));
        path = undefined;
      }
    }
    async function poll() {
      try {
        const starting = !path;
        const result = path ? await client.call('GET /kb/materials/{material_id}/note-drafts/{draft_id}', { path }) :
          await client.call('POST /kb/materials/{material_id}/note-drafts', { path: { material_id: material.id } });
        if (!starting && !live) { return; }
        path = { material_id: material.id, draft_id: result.id };
        if (!live) { discard(); return; }
        if (result.state === 'running') { pending = window.setTimeout(() => void poll(), 250); }
        else if (result.draft) {
          const d = result.draft;
          if (still) { edit(d); return; }
          const words = d.body.split(/(\s+)/);
          let k = 0;
          const step = () => {
            if (!live) { return; }
            k = Math.min(words.length, k + 6);
            reveal(words.slice(0,k).join(''));
            if (k >= words.length) { edit(d); }
            else { pending = window.setTimeout(step, 45); }
          };
          pending = window.setTimeout(step, 45);
        }
        else { report(result.error || 'Couldn’t write a draft.'); }
      } catch (error_) { if (live) { report(errorText(error_)); } }
    }
    // StrictMode cleans up the first effect immediately. Starting a paid turn must wait for that pass.
    pending = window.setTimeout(() => void poll(), 0);
    return () => { live = false; window.clearTimeout(pending); discard(); };
  }, [attempt, client, material.id, ui]);

  async function save() {
    if (!draft || saving) { return; }
    setSaving(true);
    try {
      const page = await client.call('POST /kb/wiki/notes', { body: { ...draft, sources: [material.id] } });
      close();
      ui.getState().showToast({ text: 'Saved as a note', action: {
        label: 'Open', run: () => ui.getState().openDocument({ type: 'page', id: page.id }),
      } });
    } catch (error_) { setSaving(false); report(errorText(error_)); }
  }
  return <Modal bare className="r51n" title="New note from this material" open onClose={() => { if (!saving) { close(); } }}>
    <div className="r51n-body"><h3>New note</h3>
      <p className="r51n__sub">SKAZ drafts it from the whole text and your highlights. Nothing is saved until you press Save.</p>
      <div className="r51n__src"><PaperIcon name="file-text" /><span>{material.title}</span></div>
      <label className="r51n__l"><span>Title</span><input className="r51n__t" disabled={!draft || saving} value={draft?.title ?? material.title} maxLength={250}
        onChange={(event) => draft && edit({ ...draft, title: event.target.value })} /></label>
      <label className="r51n__l"><span>Note</span><textarea className="r51n__b" ref={el => { if (el && !draft) { el.scrollTop = el.scrollHeight; } }} disabled={!draft || saving} aria-busy={!draft && !error} rows={9} maxLength={100_000}
        value={draft?.body ?? partial} onChange={(event) => draft && edit({ ...draft, body: event.target.value })} /></label>
      <footer className="dialog__foot">
      {error ? <p role="alert">{error} {!draft && <Button onClick={() => { report(''); retry(attempt + 1); }}>Try again</Button>}</p>
        : <span role="status" className="r51n__st">{draft ? 'Draft ready — edit it as you like' : 'Writing the draft…'}</span>}
      <span className="sp" />
        <Button disabled={saving} onClick={close}>Discard</Button>
        <Button variant="fill" disabled={saving || !draft?.body.trim() || !draft.title.trim()} busy={saving}
          onClick={() => void save()}>Save note</Button>
      </footer>
    </div>
  </Modal>;
}

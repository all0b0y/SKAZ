import { useState } from 'react';
import type { KbMaterial } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { getPlayback, locateMedia } from '../api/playback';
import { useLoad } from '../document/useLoad';
import { Button, Icon } from '../ui';
import { useServices } from '../state/context';

const SPEECH: ReadonlySet<KbMaterial['kind']> = new Set(['recording', 'audio', 'video', 'video_link']);

/** When nothing was recorded about the failure (an older material, a crash mid-write). */
export function fallbackReason(material: KbMaterial): string {
  return SPEECH.has(material.kind)
    ? 'Recognition stopped before it finished.'
    : 'SKAZ couldn’t read any text from this material.';
}

/**
 * A material that failed (QA B5, E10): why, in the backend's words (a scanned PDF without a text
 * layer, the provider's error, an import interrupted when SKAZ closed), and what can be done —
 * Retry for an import that can start again, Delete always. Never "the text appears here soon".
 */
export function FailedMaterial({ material, onDelete, onRetried }: {
  material: KbMaterial;
  onDelete: () => void;
  onRetried: () => void;
}) {
  const { client, bridge } = useServices();
  const local = material.can_retry && (material.kind === 'audio' || material.kind === 'video');
  const playback = useLoad(local ? material.id : null, () => getPlayback(client, material.id));
  const file = playback.state.value;
  const moved = local && file?.file_state === 'moved';
  const [reconnected, setReconnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const speech = SPEECH.has(material.kind);
  const locate = async () => {
    if (busy || !moved || !bridge.chooseMovedFile) { return; }
    setBusy(true);
    setError(null);
    try {
      const path = await bridge.chooseMovedFile(material.id);
      if (!path) { return; }
      const result = await locateMedia(client, material.id, path);
      playback.set(result);
      setReconnected(result.file_state === 'found');
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  };
  const retry = async () => {
    setBusy(true);
    setError(null);
    try {
      await client.call('POST /kb/imports/{material_id}/retry', { path: { material_id: material.id } });
      onRetried();
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="kb-excl kb-failed" role="note" aria-label={speech ? 'Recognition failed' : 'Couldn’t read'}>
      <p className="kb-excl__toggle">
        <Icon name="warning" size={14} />
        <span>{speech ? 'Recognition failed' : 'SKAZ couldn’t read this material'}</span>
      </p>
      <p className="kb-failed__reason">{material.failure_reason ?? fallbackReason(material)}</p>
      {speech && material.fragments.length > 0 && <p className="kb-muted">The text recognised before it stopped is kept below.</p>}
      {moved && <p className="kb-muted">{file.path} was moved or deleted. Find the original before retrying.</p>}
      {reconnected && <p role="status">File found. Retry to resume transcription.</p>}
      <div className="kb-failed__actions">
        {moved && bridge.chooseMovedFile && <Button size="sm" variant="outline" busy={busy}
          onClick={() => void locate()}>Find the file…</Button>}
        {material.can_retry && <Button size="sm" variant="fill" icon="retry" busy={busy && !moved}
          disabled={!!(local && bridge.chooseMovedFile && (moved || playback.state.load === 'loading'))}
          onClick={() => void retry()}>Retry</Button>}
        <Button size="sm" variant="outline" icon="trash" onClick={onDelete}>Delete</Button>
      </div>
      {error && <p className="kb-inline-error" role="alert">{error}</p>}
    </div>
  );
}

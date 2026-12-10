import { useEffect, useRef, useState } from 'react';
import type { KbRetainedAnswerFrame } from '../../../api/kb/types.gen';
import { formatTimecode } from '../../../lib/time';
import { errorText } from '../../api/client';
import { Button } from '../../ui';

export const frameTime = (timestampMs: number): string =>
  `${formatTimecode(timestampMs)}.${String(timestampMs % 1000).padStart(3, '0')}`;

const PREVIEW_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function SavedFramePreview({ frameId, timestampMs, title, caption = title, load }: {
  frameId: string;
  timestampMs: number;
  title: string;
  caption?: string;
  load: () => Promise<KbRetainedAnswerFrame>;
}) {
  const current = useRef(true);
  const objectUrl = useRef<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const time = frameTime(timestampMs);
  useEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
      if (objectUrl.current) { URL.revokeObjectURL(objectUrl.current); objectUrl.current = null; }
    };
  }, []);

  async function preview() {
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      objectUrl.current = null;
      setPreviewUrl(null);
      return;
    }
    if (busy) { return; }
    setBusy(true);
    setError(null);
    try {
      const image = await load();
      if (!current.current) { return; }
      if (image.frame_id !== frameId || !IMAGE_TYPES.has(image.media_type)
        || !Number.isSafeInteger(image.size) || image.size <= 0 || image.size > PREVIEW_BYTES
        || image.data.length !== 4 * Math.ceil(image.size / 3)) {
        throw new Error('The saved frame is unavailable.');
      }
      const bytes = Uint8Array.from(atob(image.data), (char) => char.charCodeAt(0));
      if (bytes.length !== image.size) { throw new Error('The saved frame is unavailable.'); }
      const url = URL.createObjectURL(new Blob([bytes], { type: image.media_type }));
      objectUrl.current = url;
      setPreviewUrl(url);
    } catch (error_) {
      if (current.current) { setError(errorText(error_)); }
    } finally {
      if (current.current) { setBusy(false); }
    }
  }

  return (
    <div>
      <div className="kb-msg__actions">
        <span className="kb-msg__note">{caption} · {time}</span>
        <Button size="sm" variant="quiet" busy={busy} disabled={busy} aria-expanded={previewUrl !== null}
          aria-label={`${previewUrl ? 'Hide' : 'Show'} saved frame at ${time}`} onClick={() => void preview()}>
          {previewUrl ? 'Hide frame' : 'Show saved frame'}
        </Button>
      </div>
      {previewUrl && <img src={previewUrl} alt={`${title} at ${time}`}
        style={{ maxWidth: '100%', maxHeight: '20rem' }} />}
      {error && <p className="kb-inline-error kb-inline-error--flat kb-msg__error" role="alert">{error}</p>}
    </div>
  );
}

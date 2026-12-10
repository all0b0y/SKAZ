import { useEffect, useRef, useState } from 'react';
import type { KbAnswerFrame } from '../../../api/kb/types.gen';
import { formatTimecode } from '../../../lib/time';
import { errorText, KbApiError } from '../../api/client';
import { useServices } from '../../state/context';
import { Button } from '../../ui';

const EMPTY_FRAMES: ReadonlyArray<KbAnswerFrame> = [];

/** One metadata request per visible chat or completed answer, independent of message streaming. */
export function useAnswerFrames(chatId: string | null, completedAnswerId: string | undefined): ReadonlyArray<KbAnswerFrame> {
  const { client } = useServices();
  const [snapshot, setSnapshot] = useState<{ chatId: string; frames: Array<KbAnswerFrame> } | null>(null);
  useEffect(() => {
    if (!chatId || !completedAnswerId) { return; }
    let active = true;
    void client.call('GET /kb/chats/{chat_id}/answer-frames', { path: { chat_id: chatId } })
      .then((frames) => { if (active) { setSnapshot({ chatId, frames }); } })
      .catch(() => { if (active) { setSnapshot(null); } });
    return () => { active = false; };
  }, [client, chatId, completedAnswerId]);
  return snapshot && snapshot.chatId === chatId ? snapshot.frames : EMPTY_FRAMES;
}

const frameTime = (frame: KbAnswerFrame): string =>
  `${formatTimecode(frame.timestamp_ms)}.${String(frame.timestamp_ms % 1000).padStart(3, '0')}`;

export function AnswerFrames({ chatId, frames, readOnly = false }: {
  chatId: string;
  frames: ReadonlyArray<KbAnswerFrame>;
  readOnly?: boolean;
}) {
  const visible = readOnly ? frames.filter((frame) => frame.retained) : frames;
  if (!visible.length) { return null; }
  return (
    <div role="group" aria-label="Video frames from this answer">
      {visible.map((frame) => {
        const key = chatId + '/' + frame.message_id + '/' + frame.frame_id;
        return frame.retained ? <SavedFrame key={key} chatId={chatId} frame={frame} />
          : <PinFrame key={key} chatId={chatId} frame={frame} />;
      })}
    </div>
  );
}

const PREVIEW_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function SavedFrame({ chatId, frame }: { chatId: string; frame: KbAnswerFrame }) {
  const { client } = useServices();
  const current = useRef(true);
  const objectUrl = useRef<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const time = frameTime(frame);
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
      const image = await client.call('GET /kb/chats/{chat_id}/messages/{message_id}/frames/{frame_id}', {
        path: { chat_id: chatId, message_id: frame.message_id, frame_id: frame.frame_id },
      });
      if (!current.current) { return; }
      if (image.frame_id !== frame.frame_id || !IMAGE_TYPES.has(image.media_type)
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
        <span className="kb-msg__note">{frame.label} · {time}</span>
        <Button size="sm" variant="quiet" busy={busy} disabled={busy} aria-expanded={previewUrl !== null}
          aria-label={`${previewUrl ? 'Hide' : 'Show'} saved frame at ${time}`} onClick={() => void preview()}>
          {previewUrl ? 'Hide frame' : 'Show saved frame'}
        </Button>
      </div>
      {previewUrl && <img src={previewUrl} alt={`${frame.label} at ${time}`}
        style={{ maxWidth: '100%', maxHeight: '20rem' }} />}
      {error && <p className="kb-inline-error kb-inline-error--flat kb-msg__error" role="alert">{error}</p>}
    </div>
  );
}

function PinFrame({ chatId, frame }: { chatId: string; frame: KbAnswerFrame }) {
  const { client } = useServices();
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const time = frameTime(frame);
  const done = pinned || frame.pinned;

  async function pin() {
    if (locked.current || done || unavailable) { return; }
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await client.call('POST /kb/chats/{chat_id}/messages/{message_id}/frames/{frame_id}/pin', {
        path: { chat_id: chatId, message_id: frame.message_id, frame_id: frame.frame_id },
      });
      setPinned(result.pinned);
    } catch (error_) {
      setError(errorText(error_));
      setUnavailable(error_ instanceof KbApiError
        && (error_.code === 'FRAME_EXPIRED' || error_.code === 'FRAME_UNAVAILABLE'));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="kb-msg__actions">
        <span className="kb-msg__note">{frame.label} · {time}</span>
        {done ? <span className="kb-msg__note" role="status">Frame pinned</span> : (
          <Button size="sm" variant="quiet" busy={busy} disabled={busy || unavailable}
            aria-label={`Pin frame at ${time} from ${frame.label}`} onClick={() => void pin()}>Pin frame</Button>
        )}
      </div>
      {error && <p className="kb-inline-error kb-inline-error--flat kb-msg__error" role="alert">{error}</p>}
    </div>
  );
}

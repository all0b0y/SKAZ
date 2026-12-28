import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { LOCAL_VIDEO_AUDIO_ONLY_NOTICE } from '../../materials/addItems';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Modal } from '../../ui/Modal';
import { attachmentSendBlocker, canAddAttachmentToWiki } from './draft';
import type { DraftAttachment } from './draft';
import './attachmentDrafts.css';

export interface AttachmentDraftStripProps {
  items: ReadonlyArray<DraftAttachment>;
  onRemove: (key: string) => void;
  onToggleWiki: (key: string) => void;
  renderName?: (item: DraftAttachment) => ReactNode;
  focusEditor?: () => void;
  onReplace?: (key: string) => void;
  onResolveVideo?: (key: string, proceed: boolean) => void;
  readOnly?: boolean;
}

function AttachmentThumbnail({ item }: { item: DraftAttachment }) {
  const blob = item.state === 'ready' && item.thumbnail?.type.startsWith('image/') ? item.thumbnail : undefined;
  const image = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState<Blob | undefined>();
  useLayoutEffect(() => {
    const element = image.current;
    if (!blob || !element || typeof URL.createObjectURL !== 'function') { return; }
    const src = URL.createObjectURL(blob);
    element.src = src;
    return () => { element.removeAttribute('src'); URL.revokeObjectURL(src); };
  }, [blob]);

  if (blob && failed !== blob && typeof URL.createObjectURL === 'function') { return (
    <img className="kb-attachment041-thumb" ref={image} alt="" onError={() => setFailed(blob)} />
  ); }
  return <Icon name={item.source === 'link' ? 'link' : item.source === 'text' ? 'text' : 'materials'} size={16} />;
}

function attachmentStatus(item: DraftAttachment): string | null {
  if (item.state === 'failed') { return item.error || 'Attachment failed.'; }
  if (item.state === 'adding') { return 'Preparing…'; }
  if (item.state === 'confirming') { return 'Awaiting confirmation'; }
  return item.alreadyInLibrary ? 'Already in your library' : null;
}

/** Key the strip by the active draft ID so an open detail follows the originating chat only. */
export function AttachmentDraftStrip({ items, onRemove, onToggleWiki, renderName, focusEditor, onReplace, onResolveVideo, readOnly }: AttachmentDraftStripProps) {
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [visible, setVisible] = useState(2);
  const rowRef = useRef<HTMLUListElement | null>(null);
  const detailsRef = useRef<HTMLUListElement | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const removedKey = useRef<string | null>(null);
  const noticeId = useId();
  const modalOpen = overflowOpen && items.length > 0;
  const video = items.find((item) => item.state === 'confirming');
  const videoReplacement = items.find((item) => item.state === 'confirming' && item.replaceKey)?.key;

  const hasItems = items.length > 0;
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || typeof ResizeObserver !== 'function') { return; }
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? 0;
      if (width) { setVisible(width < 360 ? 1 : width < 560 ? 2 : 3); }
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [hasItems]);

  useLayoutEffect(() => {
    if (removedKey.current === null || items.some((item) => item.key === removedKey.current)) { return; }
    removedKey.current = null;
    if (modalOpen) { detailsRef.current?.focus({ preventScroll: true }); }
    else if (!opener.current) {
      const first = rowRef.current?.querySelector('button');
      if (first) { first.focus({ preventScroll: true }); }
      else { focusEditor?.(); }
    }
  }, [items, modalOpen, focusEditor]);

  useEffect(() => {
    if (modalOpen || !opener.current) { return; }
    const target = opener.current.isConnected ? opener.current : rowRef.current?.querySelector('button');
    opener.current = null;
    if (target) { target.focus({ preventScroll: true }); }
    else { focusEditor?.(); }
  }, [modalOpen, focusEditor]);

  const [lastReplacement, setLastReplacement] = useState(videoReplacement);
  if (lastReplacement !== videoReplacement) {
    setLastReplacement(videoReplacement);
    if (videoReplacement && overflowOpen) { setOverflowOpen(false); }
  }
  if (!items.length && overflowOpen) { setOverflowOpen(false); }
  if (!items.length) { return null; }

  const ordered = [...items.filter((item) => item.state === 'failed'), ...items.filter((item) => item.state !== 'failed')];
  const hiddenCount = Math.max(0, items.length - visible);
  const blocker = attachmentSendBlocker(items);
  const failed = items.some((item) => item.state === 'failed');
  const openView = (button: HTMLButtonElement) => {
    opener.current = button;
    setOverflowOpen(true);
  };
  const removeButton = (item: DraftAttachment) => (
    <button type="button" className="kb-attachment041-remove" aria-label={`Remove ${item.name}`} disabled={readOnly} onClick={() => {
      removedKey.current = item.key;
      onRemove(item.key);
    }}>
      <Icon name="close" size={14} />
    </button>
  );

  return <>
    <ul ref={rowRef} className="kb-attachment041-row" aria-label="Draft attachments">
      {ordered.slice(0, visible).map((item) => {
        const status = attachmentStatus(item);
        return (
          <li key={item.key} className="kb-attachment041-chip" data-state={item.state}>
            {renderName?.(item) ?? (
              <span className="kb-attachment041-main" title={item.name}>
                <AttachmentThumbnail item={item} />
                <span className="kb-attachment041-text">
                  <span>{item.name}</span>
                  {status && <small className="kb-attachment041-meta">{status}</small>}
                </span>
              </span>
            )}
            {!item.text && canAddAttachmentToWiki(item) && <label className="kb-attachment__wiki">
              <input type="checkbox" aria-label={`In wiki: ${item.name}`} checked={item.inWiki} disabled={readOnly}
                onChange={() => onToggleWiki(item.key)} />In wiki</label>}
            {item.state === 'failed' && onReplace && item.source === 'file' &&
              <Button size="sm" disabled={readOnly || items.some((entry) => entry.replaceKey === item.key)}
                onClick={() => onReplace(item.key)} aria-label={`Replace ${item.name}`}>Replace file</Button>}
            {removeButton(item)}
          </li>
        );
      })}
      {hiddenCount > 0 && (
        <li>
          <button type="button" className="kb-attachment041-more" aria-haspopup="dialog"
            aria-label={`Show all ${items.length} attachments`} onClick={(event) => openView(event.currentTarget)}>+{hiddenCount}</button>
        </li>
      )}
    </ul>
    {video && onResolveVideo && (
      <div key={video.key} className="kb-attachment041-confirm" role="group" aria-label={`Import audio from ${video.name}`}
        onKeyDown={(event) => {
          if (event.repeat && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); }
          if (event.key !== 'Escape' || readOnly) { return; }
          event.preventDefault();
          event.stopPropagation();
          onResolveVideo(video.key, false);
        }}>
        <div className="kb-attachment041-confirm-copy">
          <strong>{video.name}</strong>
          <p id={noticeId} role="status">{LOCAL_VIDEO_AUDIO_ONLY_NOTICE}</p>
        </div>
        <div className="kb-attachment041-confirm-actions">
          <Button size="sm" variant="quiet" disabled={readOnly} onClick={(event) => {
            if (event.detail < 2) { onResolveVideo(video.key, false); }
          }}>Cancel</Button>
          <Button size="sm" disabled={readOnly} aria-describedby={noticeId} onClick={(event) => {
            if (event.detail < 2) { onResolveVideo(video.key, true); }
          }}>Import audio</Button>
        </div>
      </div>
    )}
    {blocker && !video && (
      <p className="kb-attachment041-blocker" role={failed ? 'alert' : 'status'} title={blocker}>{blocker}</p>
    )}
    <Modal open={modalOpen} onClose={() => setOverflowOpen(false)} title="Attachments" className="kb-attachment041-dialog">
      <ul ref={detailsRef} className="kb-attachment041-details" aria-label="Attachments" tabIndex={-1}>
        {items.map((item) => {
          const status = attachmentStatus(item);
          return (
            <li key={item.key} className="kb-attachment041-detail" data-state={item.state}>
              <AttachmentThumbnail item={item} />
              <div className="kb-attachment041-detail-text">
                {renderName?.(item) ?? <strong>{item.name}</strong>}
                {status && <p className="kb-attachment041-meta">{status}</p>}
                {canAddAttachmentToWiki(item) && (
                  <label className="kb-attachment__wiki">
                    <input type="checkbox" checked={item.inWiki} disabled={readOnly} onChange={() => onToggleWiki(item.key)} />
                    In wiki
                  </label>
                )}
              </div>
              {item.state === 'failed' && item.source === 'file' && onReplace && (
                <Button size="sm" variant="outline" disabled={readOnly || items.some((entry) => entry.replaceKey === item.key)} aria-label={`Replace ${item.name}`}
                  onClick={() => { removedKey.current = item.key; onReplace(item.key); }}>Replace file</Button>
              )}
              {removeButton(item)}
            </li>
          );
        })}
      </ul>
    </Modal>
  </>;
}

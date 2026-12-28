import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { KbFilePart } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { PaperIcon } from '../paper/Icon';
import { useServices } from '../state/context';
import { FileToolDialog } from '../ui/FileToolDialog';

interface FileResultProps { chatId: string; messageId: string; file: KbFilePart }
const MAX_THUMBNAIL = 2 * 1024 ** 2;

function kindFor(mime: string) {
  if (mime === 'text/csv' || mime === 'text/tab-separated-values') { return 'Table'; }
  if (mime.startsWith('image/')) { return 'Image'; }
  if (mime === 'text/calendar') { return 'Calendar'; }
  if (mime === 'application/json' || mime === 'text/json' || mime.endsWith('+json')) { return 'Data'; }
  return mime.startsWith('text/') ? 'Text' : 'File';
}

function fileSize(size: number) {
  if (size < 1024) { return `${size} B`; }
  const mb = size >= 1024 ** 2;
  return `${Number((size / (mb ? 1024 ** 2 : 1024)).toFixed(1))} ${mb ? 'MB' : 'KB'}`;
}

/** Keep the header and nine rows, counting later records without rendering them.
 * Delimiters and line breaks inside quoted fields belong to the same cell. */
function TablePreview({ text, separator }: { text: string; separator: string }) {
  const rows: string[][] = [];
  let more = 0;
  let row: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === '"' && (quoted || i === start)) {
      if (quoted && text[i + 1] === '"') { i++; }
      else { quoted = !quoted; }
    } else if (!quoted && (c === separator || c === '\n' || c === '\r' || i === text.length)) {
      if (i === start && i === text.length && !row.length) { break; }
      if (rows.length < 10) {
        const value = text.slice(start, i);
        row.push(value.startsWith('"') ? value.slice(1, -1).replace(/""/gu, '"') : value);
      }
      if (c !== separator) {
        if (rows.length < 10) { rows.push(row); row = []; } else { more++; }
        if (c === '\r' && text[i + 1] === '\n') { i++; }
      }
      start = i + 1;
    }
  }
  const [header, ...body] = rows;
  if (!header || quoted) { return <pre>{text}</pre>; }
  return <table className="rf53-dlg__tab">
    <thead><tr>{header.map((cell, i) => <th key={i}>{cell}</th>)}</tr></thead>
    <tbody>
      {body.map((record, i) => <tr key={i}>{record.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}
      {more > 0 && <tr className="more"><td colSpan={header.length}>{more} more {more === 1 ? 'row' : 'rows'}</td></tr>}
    </tbody>
  </table>;
}

export function ResultFile(props: FileResultProps) {
  const { chatId, messageId, file } = props;
  return <ResultForFile key={JSON.stringify([chatId, messageId, file.id, file.name, file.mime_type, file.size])} {...props} />;
}

function ResultForFile({ chatId, messageId, file }: FileResultProps) {
  const { client } = useServices();
  const [preview, setPreview] = useState<string | null>(null);
  const [thumbnail, setThumbnail] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const url = useRef('');
  const request = useRef<Promise<void> | null>(null);
  const current = useRef(true);
  const mime = (file.mime_type.split(';')[0] ?? '').trim().toLowerCase();
  const image = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime);
  const plain = mime.startsWith('text/') || mime === 'application/json';
  const thumb = image && file.size <= MAX_THUMBNAIL;
  const kind = kindFor(mime);
  const info = `${kind} · ${fileSize(file.size)}`;

  const load = useCallback(async () => {
    const result = await client.call('GET /kb/chats/{chat_id}/messages/{message_id}/files/{file_id}', {
      path: { chat_id: chatId, message_id: messageId, file_id: file.id },
    });
    if (!current.current) { return; }
    const bytes = Uint8Array.from(atob(result.data), char => char.charCodeAt(0));
    if (result.id !== file.id || result.name !== file.name || result.mime_type !== file.mime_type ||
        bytes.length !== file.size || result.size !== bytes.length) { throw new Error('The original file is unavailable.'); }
    if (plain) { setText(new TextDecoder().decode(bytes)); }
    url.current = URL.createObjectURL(new Blob([bytes], { type: image ? mime : 'application/octet-stream' }));
    if (thumb) { setThumbnail(url.current); }
  }, [chatId, client, file.id, file.name, file.mime_type, file.size, image, messageId, mime, plain, thumb]);

  const ensureFile = useCallback(async () => {
    if (url.current) { return; }
    try {
      request.current ??= load();
      await request.current;
    } catch (error_) {
      if (current.current) { setError(errorText(error_)); }
    } finally { request.current = null; }
  }, [load]);

  useEffect(() => {
    current.current = true;
    if (thumb) { void ensureFile(); }
    return () => {
      current.current = false;
      if (url.current) { URL.revokeObjectURL(url.current); url.current = ''; }
    };
  }, [thumb, ensureFile]);

  async function open(download: boolean) {
    setBusy(true); setError('');
    await ensureFile();
    if (!current.current) { return; }
    setBusy(false);
    if (!url.current) { return; }
    if (download) {
      const link = document.createElement('a');
      link.href = url.current; link.download = file.name; link.click();
    } else { setPreview(url.current); }
  }
  return <>
    <div className="rf53" role="group" aria-label="Result file">
      {thumbnail ? <span className="rf53__thumb"><img src={thumbnail} alt="" /></span>
        : <span className="rf53__tile" aria-hidden="true"><b>{file.name.split('.').pop()}</b></span>}
      <span className="rf53__t">
        <b>{file.name}</b><small>{info}</small>
        {error && <small role="alert">{error}</small>}
      </span>
      <span className="rf53__a">
        {(plain || image) && <button type="button" className="x-note__a" disabled={busy} onClick={() => void open(false)}>Preview</button>}
        <button type="button" className="x-note__a" disabled={busy} onClick={() => void open(true)}>Download</button>
      </span>
    </div>
    {preview && createPortal(<FileToolDialog preview title={file.name} close={() => setPreview(null)}>
      <header className="rf53-dlg__h">
        <div><h3>{file.name}</h3><small>{info} · made by the agent in this chat</small></div>
        <button type="button" className="ib" aria-label="Close" onClick={() => setPreview(null)}><PaperIcon name="x" /></button>
      </header>
      {image ? <div className="rf53-dlg__img"><img src={preview} alt={file.name} /></div>
        : kind === 'Table' ? <TablePreview text={text} separator={mime === 'text/csv' ? ',' : '\t'} /> : <pre>{text}</pre>}
      <footer className="rf53-dlg__f">
        <span>Opens from the agent’s result; nothing is added to your library.</span>
        <button type="button" className="btn fill sm" autoFocus onClick={() => void open(true)}>
          <PaperIcon name="download" />Download
        </button>
      </footer>
    </FileToolDialog>, document.body)}
  </>;
}

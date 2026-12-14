import { useState } from 'react';
import type { KbChatExport } from '../../api/kb/types.gen';
import { copyToClipboard } from '../../lib/clipboard';
import { errorText } from '../api/client';
import { useServices } from '../state/context';
import { Button, Modal } from '../ui';

const formats = [
  ['markdown', 'Markdown', 'With a sources section at the end'],
  ['text', 'Plain text', 'Just the conversation'],
  ['quotes', 'Quotes only', 'Every cited line with its source'],
] as const;

export function ExportChat({ chatId, onClose, onNotice }: {
  chatId: string; onClose: () => void; onNotice: (notice: string) => void;
}) {
  const { chats, bridge } = useServices();
  const [format, setFormat] = useState<KbChatExport['format']>('markdown');
  const [busy, setBusy] = useState<'copy' | 'download' | null>(null);
  const [error, setError] = useState('');
  const run = async (action: 'copy' | 'download') => {
    setBusy(action);
    setError('');
    try {
      const result = await chats.getState().exportChat(chatId, format);
      if (!result.ok) { setError(result.error); return; }
      const { file_name, content } = result.value;
      if (!content.trim()) {
        setError(format === 'quotes' ? 'There are no cited lines in this chat.' : 'This chat is empty.');
        return;
      }
      if (action === 'copy') {
        if (!await copyToClipboard(content)) { setError('Couldn’t copy the chat.'); return; }
        onNotice('Copied to clipboard.');
      } else {
        if (!bridge.saveTextFile) { setError('Saving files isn’t available in this window.'); return; }
        const saved = await bridge.saveTextFile({ suggested_name: file_name, text: content });
        if (!saved.saved) { return; }
        onNotice(`Exported to ${saved.path ?? file_name}`);
      }
      onClose();
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal open onClose={() => { if (!busy) { onClose(); } }} title="Export chat" className="kb-confirm">
      <div className="kb-confirm__body">
        <p>Citations stay linked to the sources, so the export reads on its own.</p>
        <div className="dlg-add" role="radiogroup" aria-label="Export format">
          {formats.map(([value, title, hint]) => (
            <label className="dlg-add__row" key={value}>
              <input type="radio" name="format" checked={format === value} disabled={Boolean(busy)}
                onChange={() => { setError(''); setFormat(value); }} />
              <span className="t"><b>{title}</b><small>{hint}</small></span>
            </label>
          ))}
        </div>
        {error && <p role="alert">{error}</p>}
      </div>
      <footer className="dialog__foot">
        <Button variant="quiet" disabled={Boolean(busy)} onClick={onClose}>Cancel</Button>
        <Button icon="copy" busy={busy === 'copy'} disabled={Boolean(busy)} onClick={() => void run('copy')}>Copy</Button>
        <Button icon="export" variant="fill" busy={busy === 'download'} disabled={Boolean(busy)}
          onClick={() => void run('download')}>Download</Button>
      </footer>
    </Modal>
  );
}

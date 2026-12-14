import { useRef, useState } from 'react';
import type { KbRef } from '../../api/kb/types.gen';
import { Button, Icon, IconButton, Popover } from '../ui';
import { useMentions } from './MentionPopup';
import type { DraftFile } from './attachmentDrafts041/draft';

export function AddToMessage({ disabled, onChoose, onAttach, onDropFiles, onReference, folder }: {
  disabled: boolean;
  onChoose?: (stage?: (files: Array<DraftFile>) => void) => void;
  onAttach: (files: Array<DraftFile>) => void;
  onDropFiles: (files: Array<File>) => Array<DraftFile>;
  onReference: (items: Array<KbRef>) => void;
  folder: string;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [library, setLibrary] = useState(true);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Array<KbRef>>([]);
  const [files, setFiles] = useState<Array<DraftFile>>([]);
  const { options, loading, error } = useMentions(open && library ? query : null);
  const close = () => { setOpen(false); setQuery(''); setSelected([]); setFiles([]); setLibrary(true); };
  const rows = options.filter((option) => option.ref.type !== 'chat');
  const stage = (more: Array<DraftFile>) => setFiles((current) => [...current, ...more]);

  return <>
    <IconButton ref={anchor} icon="plus" label="Add files or reference" disabled={disabled}
      aria-haspopup="dialog" aria-expanded={open} onMouseDown={(event) => event.preventDefault()}
      onClick={() => open ? close() : setOpen(true)} />
    <Popover open={open} anchorRef={anchor} label="Add to the message" placement="top-start"
      className="kb-add-message" width={404} onClose={close}>
      <div className="kb-mention-scopes" role="tablist" aria-label="Add to the message">
        <button type="button" role="tab" aria-selected={library} onClick={() => setLibrary(true)}>From library</button>
        {onChoose && <button type="button" role="tab" aria-selected={!library}
          onClick={() => setLibrary(false)}>New material</button>}
      </div>
      {library ? <>
        <input type="search" autoFocus aria-label="Find in your library" placeholder="Find in your library"
          value={query} maxLength={200} onChange={(event) => setQuery(event.currentTarget.value)} />
        <div className="kb-mentions__list" role="listbox" aria-label="References" aria-multiselectable="true">
          {onChoose && !query && <button type="button" role="option" aria-selected={false}
            onClick={() => { close(); onChoose(); }}><Icon name="upload" size={14} />Add files…</button>}
          {rows.map(({ ref, icon, meta }) => {
            const picked = selected.find((item) => item.id === ref.id && item.type === ref.type);
            return <button type="button" role="option" key={ref.type + ref.id} aria-label={ref.title + ' ' + meta} aria-selected={!!picked}
              onClick={() => setSelected(picked ? selected.filter((item) => item !== picked) : [...selected, ref])}>
              <Icon name={picked ? 'check' : icon} size={15} />
              <span>{ref.title}<small>{meta}</small></span>
            </button>;
          })}
        </div>
        {!rows.length && <p role="status">{error || (loading ? 'Reading the library…' : 'Nothing matches «' + query + '»')}</p>}
        <footer>
          <small>{selected.length ? selected.length + ' selected' : 'Choose one or several'}</small>
          <Button variant="fill" size="sm" disabled={!selected.length || disabled}
            onClick={() => { onReference(selected); close(); }}>Reference</Button>
        </footer>
      </> : <>
        <button type="button" className="kb-add-message__drop" onClick={() => onChoose?.(stage)}
          onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
            stage(onDropFiles(Array.from(event.dataTransfer.files)));
          }}>
          <b>Drop files here, or choose them</b>
          <small>PDF, slides, photos, audio, video, .md, .txt</small>
        </button>
        <ol>{files.map((file, index) => <li key={index}>
          <span>{file.name}</span><IconButton icon="close" size="sm" label={'Remove ' + file.name}
            onClick={() => setFiles(files.filter((_, i) => i !== index))} />
        </li>)}</ol>
        <footer>
          <small>Into «{folder}» · the originals stay where they are</small>
          <Button variant="fill" size="sm" disabled={!files.length || disabled}
            onClick={() => { onAttach(files); close(); }}>Add and reference</Button>
        </footer>
      </>}
    </Popover>
  </>;
}

import { PaperIcon } from '../paper/Icon';
import { useRef, useState } from 'react';
import type { KbRef } from '../../api/kb/types.gen';
import { Icon, Popover } from '../ui';
import { useMentions } from './MentionPopup';
import type { DraftFile } from './attachmentDrafts041/draft';

export function AddToMessage({ disabled, onChoose, onAttach, onDropFiles, onReference, folder, onDictate }: {
  onDictate?: () => void;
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
    <button className="ib sm" ref={anchor} aria-label="Add files or reference" disabled={disabled}
      aria-haspopup="dialog" aria-expanded={open} onMouseDown={(event) => event.preventDefault()}
      onClick={() => open ? close() : setOpen(true)}><PaperIcon name="plus" /></button>
    <Popover open={open} anchorRef={anchor} label="Add to the message" placement="top-start"
      className="a9w" width={468} scope="window" onClose={close}>
      <div className="a9" data-tab={library ? 'lib' : 'new'}>
        <div className="a9__seg" role="tablist" aria-label="Add to the message">
          <span className="a9__pill" aria-hidden="true" ref={(pill) => {
            const tab = pill?.parentElement?.querySelector<HTMLButtonElement>('[aria-selected=true]');
            if (!pill || !tab) { return; }
            if (!pill.style.width) { pill.style.transition = 'none'; }
            pill.style.width = `${tab.offsetWidth}px`;
            pill.style.transform = `translateX(${tab.offsetLeft - 3}px)`;
            void pill.offsetWidth;
            pill.style.transition = '';
          }} />
        <button type="button" role="tab" data-v="lib" aria-selected={library} onClick={() => setLibrary(true)}>From library</button>
        {onChoose && <button type="button" role="tab" data-v="new" aria-selected={!library}
          onClick={() => setLibrary(false)}>New material</button>}
      </div>
        <section className="a9__pane" data-pane="lib" hidden={!library}>
          <label className="a9__q"><PaperIcon name="search" />
            <input autoFocus aria-label="Find in your library" placeholder="Find in your library" spellCheck={false}
              autoComplete="off" value={query} maxLength={200} onChange={(event) => setQuery(event.currentTarget.value)} />
          </label>
          <ul className="a9__list" role="listbox" aria-label="References" aria-multiselectable="true">
            {rows.map(({ ref, icon, meta }) => {
              const picked = selected.find((item) => item.id === ref.id && item.type === ref.type);
              const pick = () => setSelected(picked ? selected.filter((item) => item !== picked) : [...selected, ref]);
              return <li className="a9__it" role="option" tabIndex={0} key={ref.type + ref.id} aria-label={ref.title + ' ' + meta}
                aria-selected={!!picked} onClick={pick} onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
                }}>
                <span className="a9__ck" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M3.6 8.4l2.9 2.9 5.9-6.6" /></svg></span>
                <Icon name={icon} size={15} /><span className="t">{ref.title}<small>{meta}</small></span>
              </li>;
            })}
            {!rows.length && <li className="a9__none" role="status">{error || (loading ? 'Reading the library…' : 'Nothing matches «' + query + '»')}</li>}
          </ul>
          <div className="a9__foot">
            <span>{selected.length ? selected.length + ' selected' : 'Choose one or several'}</span>
            {onDictate && <button className="btn ghost sm" onClick={() => { close(); onDictate(); }}>Dictate</button>}
            <button className="btn fill sm" disabled={!selected.length || disabled}
              onClick={() => { onReference(selected); close(); }}>Reference</button>
          </div>
        </section>
        <section className="a9__pane" data-pane="new" hidden={library}>
          <button type="button" className="a9-drop" onClick={() => onChoose?.(stage)}
            onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); event.currentTarget.dataset.over = 'true'; }}
            onDragLeave={(event) => { delete event.currentTarget.dataset.over; }}
            onDrop={(event) => {
              event.preventDefault();
              event.stopPropagation();
              delete event.currentTarget.dataset.over;
              stage(onDropFiles(Array.from(event.dataTransfer.files)));
            }}>
            <span className="a9-drop__grid" aria-hidden="true" />
            <span className="a9-drop__card" aria-hidden="true"><i /><i /><i /></span>
            <b>Drop files here, or choose them</b><small>PDF, slides, photos, audio, video, .md, .txt</small>
          </button>
          <ol className="a9__files" hidden={!files.length}>{files.map((file, index) => <li className="a9__f" key={index}>
            <span className="ai-tag">{file.name.split('.').pop()?.toUpperCase()}</span><span className="t">{file.name}</span>
            <button className="ib sm" aria-label={'Remove ' + file.name} onClick={() => setFiles(files.filter((_, i) => i !== index))}>
              <PaperIcon name="x" /></button>
          </li>)}</ol>
          <div className="a9__foot">
            <span>Into «{folder}» · the originals stay where they are</span>
            <button className="btn fill sm" disabled={!files.length || disabled}
              onClick={() => { onAttach(files); close(); }}>Add and reference</button>
          </div>
        </section>
      </div>
    </Popover>
  </>;
}

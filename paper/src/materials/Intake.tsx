import { AnimalLoader } from '../shared/AnimalLoader';
import { isElement } from '../shared/dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { Dialog, Icon, get, go, report, toast, useData, useRoute } from '../core';
import type { KbWikiSettings } from '../types';
import { itemHTML } from './reference';
import { Picker } from './Controls';
import { bytes, INBOX, useFolder } from './catalog';
import { duplicate, embeddedChoices, fromText, importItems, inputs, isLinks, native } from './ingestion';
import type { Input } from './ingestion';

export { IntakeTray } from './Tray';
export { DropZone } from './DropZone';

type Props = {folderId?: string; onClose: () => void; files?: Array<File>};
const languageOptions = [['', 'Detect'], ['ru', 'Russian'], ['en', 'English'], ['de', 'German']] as const;
const modes = [['text', 'Page text', 'the article text and its pictures'], ['video', 'Transcript', 'the transcript'],
  ['both', 'Both', 'the article text and the transcript']] as const;

function hover(e: MouseEvent<HTMLDivElement>) {
  const box = e.currentTarget;
  const r = box.getBoundingClientRect();
  const scale = r.width / box.offsetWidth || 1;
  box.style.setProperty('--mx', (e.clientX - r.left) / scale + 'px');
  box.style.setProperty('--my', (e.clientY - r.top) / scale + 'px');
}

function grow(field: HTMLTextAreaElement) {
  field.style.height = 'auto';
  field.style.height = Math.min(field.scrollHeight, 140) + 'px';
}

export default function Intake({folderId, files, onClose}: Props) {
  const route = useRoute();
  const [folder, setFolder] = useState(folderId ?? (route.s === 'materials' && route.p.f || INBOX));
  const target = useFolder(folder, []);
  const [items, setItems] = useState<Array<Input>>([]);
  const [override, setOverride] = useState<boolean>();
  const [language, setLanguage] = useState('');
  const [pending, setPending] = useState(0);
  const [adding, setAdding] = useState(false);
  const checking = useRef<AbortController>();
  useLayoutEffect(() => () => checking.current?.abort(), []);
  const [over, setOver] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(false);
  const settings = useData(items.length ? 'settings:wiki:intake' : null,
    () => get<KbWikiSettings>('/kb/settings/wiki'));
  const ready = items.filter(item => !item.error && !item.duplicate);
  const waitingSettings = items.length > 0 && override === undefined && settings.loading;
  const settingsError = items.length > 0 && override === undefined && !!settings.error;
  const wiki = override ?? !!(settings.data && ready.length && ready.every(item =>
    item.text ? settings.data?.auto_add_text : settings.data?.auto_add_files_links));
  const speech = ready.some(item => item.speech || item.mode && item.mode !== 'text');
  const busy = pending > 0 || adding;
  const addInputs = useCallback(async (rows: Array<Input>) => {
    if (!rows.length) {return;}
    setItems(list => list.concat(rows));
    const checks = rows.filter(row => row.link || row.file?.sha256);
    if (!checks.length) {return;}
    setPending(x => x + 1);
    try {
      // Limit native-to-backend concurrency for large Finder drops.
      for (let n = 0; n < checks.length; n += 4) {
        const ids = await Promise.all(checks.slice(n, n + 4).map(async item =>
          [item.key, await duplicate(item).catch(() => undefined)] as const));
        if (ids.some(([, id]) => id)) {
          const seen = new Map(ids);
          setItems(list => list.map(row => seen.get(row.key) ? {...row, duplicate: seen.get(row.key)} : row));
        }
      }
    } finally { setPending(x => x - 1); }
  }, []);
  const choose = useCallback(async (dropped?: Array<File>) => {
    setPending(x => x + 1);
    try {
      const bridge = native();
      const batch = dropped ? await bridge.droppedMaterialFiles(dropped) : await bridge.chooseMaterialFiles();
      const rows = inputs(batch);
      if (dropped?.length && !rows.length) {throw new Error('Choose a file saved on this computer.');}
      await addInputs(rows);
    } catch (error) { report(error); } finally { setPending(x => x - 1); }
  }, [addInputs]);
  useEffect(() => {
    if (!files?.length) {return;}
    let current = true;
    queueMicrotask(() => { if (current) {void choose(files);} });
    return () => {current = false;};
  }, [files, choose]);

  function stage(raw: string) {
    const rows = fromText(raw);
    if (!rows.length) {return;}
    if (field.current) { field.current.value = ''; grow(field.current); }
    setDraft(false);
    void addInputs(rows);
  }

  function cancel() {
    checking.current?.abort();
    onClose();
  }

  async function add() {
    if (busy || checking.current) {return;}
    if (draft && field.current) {
      stage(field.current.value);
      return;
    }
    if (!draft && (waitingSettings || settingsError)) {return;}
    if (!ready.length) {return;}
    const controller = new AbortController();
    checking.current = controller;
    setAdding(true);
    try {
      const checks = await embeddedChoices(ready, controller.signal);
      if (controller.signal.aborted) {return;}
      if ([...checks.values()].some(check => check.error || check.video)) {
        // Excluding a failed link must never turn Wiki on for the remaining rows.
        if (!wiki) {setOverride(false);}
        setItems(list => list.map(row => {
          const check = checks.get(row.key);
          if (!check) {return row;}
          if (check.error) {return {...row, error: check.error};}
          if (check.video) {return {...row, mode: 'both' as const, keep: modes[2][2]};}
          return {...row, checkedLink: true};
        }));
        return;
      }
      onClose();
      void importItems(ready, {folderId: folder, folder: target?.name || 'Inbox', language: language || null, toWiki: wiki}).catch(report);
    } finally {
      checking.current = undefined;
      if (!controller.signal.aborted) {setAdding(false);}
    }
  }
  const total = ready.reduce((sum, item) => sum + (item.size ?? 0), 0);
  return <Dialog title="Add material" hideTitle className="dlg-intake" onClose={cancel}>
    <div className="ai-head"><h3>Add material</h3><button type="button" className="ai-rec" data-act="ai-record" disabled={adding} onClick={() => {
      onClose();
      window.dispatchEvent(new Event('paper:record'));
    }}><Icon name="mic"/>Record instead</button></div>
    <div className="ai-drop" data-role="ai-drop" data-over={over} onPointerMove={hover}
      onDragOver={e => { e.preventDefault(); e.stopPropagation(); hover(e); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={e => {
        e.preventDefault();
        e.stopPropagation();
        setOver(false);
        if (!adding && e.dataTransfer.files.length) {void choose(Array.from(e.dataTransfer.files));}
      }}>
      <span className="a9-drop__grid" aria-hidden="true"/>
      <textarea className="ai-paste" data-role="ai-paste" rows={1} placeholder="Paste a link or any text…"
        aria-label="Link or any text" ref={field} autoFocus disabled={adding}
        onChange={e => { grow(e.currentTarget); setDraft(!!e.target.value.trim()); }}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) {return;}
          e.preventDefault();
          stage(e.currentTarget.value);
        }} onPaste={e => {
          const pasted = e.clipboardData.getData('text/plain');
          if (e.currentTarget.value.trim() || !isLinks(pasted)) {return;}
          e.preventDefault();
          stage(pasted);
        }}/>
      <div className="ai-drop__row"><span>or drop files · PDF, slides, photos, audio, video, .md, .txt</span>
        <button type="button" className="btn line sm" data-act="ai-files" disabled={busy} onClick={() => void choose()}>Choose files…</button>
      </div>
    </div>
    <ol className="ai-list" data-role="ai-list" hidden={!items.length} style={{maxHeight: '40vh', overflowY: 'auto'}}>
      {items.map(item => <li key={item.key} className="ai-it" data-id={item.key} data-dup={item.duplicate ? '' : undefined}
        data-bad={item.error ? '' : undefined} style={{contentVisibility: 'auto', containIntrinsicSize: 'auto 64px'}}
        onClick={event => {
          if (adding) {return;}
          if (!isElement(event.target)) {return;}
          const button = event.target.closest<HTMLElement>('[data-act]');
          const act = button?.dataset.act;
          if (act === 'ai-rm') {setItems(list => list.filter(row => row.key !== item.key));}
          if (act === 'ai-open-dup' && item.duplicate) {
            onClose();
            go('materials', {m: item.duplicate});
          }
          if (act === 'ai-take') {
            const option = modes.find(([mode]) => mode === button?.dataset.v);
            if (option) {setItems(list => list.map(row =>
              row.key === item.key ? {...row, mode: option[0], keep: option[2]} : row));}
          }
        }}
        dangerouslySetInnerHTML={{__html: itemHTML({id: item.key, name: item.name, kind: item.kind, keep: item.keep,
          size: item.size ? bytes(item.size) : undefined, dup: item.duplicate, bad: item.error, take: item.mode, video: !!item.mode})}}/>)}
    </ol>
    <div data-role="ai-opts">{!!items.length && <div className="ai-opts">
      <div className="ai-opt"><span>Folder</span>
        <Picker label="Folder" selected={folder} caption={target?.name || 'Inbox'} onPick={setFolder} disabled={adding}/>
      </div>
      <label className="ai-opt ai-opt--sw"><button type="button" className="switch" data-act="ai-wiki" role="switch" aria-checked={wiki}
        disabled={adding || waitingSettings} aria-label="Add to wiki after reading" onClick={() => setOverride(!wiki)}/><span>Add to wiki after reading</span></label>
      {items.length > 0 && settings.error && <p className="t-meta" role="alert">{settings.error.message}{' '}
        <button type="button" className="btn ghost sm" onClick={settings.reload}>Retry</button></p>}
      {speech && <label className="ai-opt"><span>Spoken language</span>
        <select data-role="ai-lang" aria-label="Spoken language" value={language} disabled={adding}
          onChange={e => setLanguage(e.target.value)}>
          {languageOptions.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select></label>}
    </div>}</div>
    <div className="dialog__foot ai-foot" data-role="ai-foot">
      <span className="ai-sum" role="status">{(busy || waitingSettings) && <AnimalLoader size="inline"/>} {ready.length ? total ? <><b>{bytes(total)}</b> · total size of source files</>
        : ready.length + (ready.length === 1 ? ' material' : ' materials') : busy ? 'Checking materials…' : 'Nothing to add yet'}</span>
      <button type="button" className="btn ghost" data-act="dialog-close" onClick={cancel}>Cancel</button>
      <button type="button" className="btn fill" data-act="ai-add" disabled={busy || (!ready.length && !draft) || (!draft && (waitingSettings || settingsError))}
        onClick={() => void add().catch(() => toast('Couldn’t add this material.', 'error'))}>
        {draft ? 'Add' : ready.length ? 'Add ' + ready.length : 'Add'}
      </button>
    </div>
  </Dialog>;
}

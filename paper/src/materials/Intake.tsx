import './intake.css';
import { AnimalLoader } from '../shared/AnimalLoader';
import { isElement } from '../shared/dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { MATERIAL_EXTENSIONS, classifyMaterialExtension } from '../../../electron/nativeIntake041/formats';
import { Dialog, Icon, get, go, report, toast, useData, useRoute } from '../core';
import type { KbWikiSettings } from '../types';
import { itemHTML } from './reference';
import { Picker } from './Controls';
import { bytes, INBOX, useFolder } from './catalog';
import { duplicate, embeddedChoices, fromText, importItems, inputs, isLinks, native } from './ingestion';
import type { Input } from './ingestion';

export { IntakeWatch } from './IntakeWatch';
export { DropZone } from './DropZone';

type Props = {folderId?: string; onClose: () => void; files?: Array<File>};
const languageOptions = [['', 'Detect'], ['ru', 'Russian'], ['en', 'English'], ['de', 'German']] as const;
const modes = [['text', 'Page text', 'the article text and its pictures'], ['video', 'Transcript', 'the transcript'],
  ['both', 'Both', 'the article text and the transcript']] as const;

// Keep opaque file selections and drafts only in memory for this library.
type Suspended = {folder:string;items:Array<Input>;language:string;override?:boolean;text:string};
let saved:Suspended|undefined;
window.addEventListener('paper:library-changed',()=>{saved=undefined;});

const formatGroups=Array.from(MATERIAL_EXTENSIONS.reduce((groups,ext)=>{
  const limit=classifyMaterialExtension('file.'+ext)?.maxBytes;
  if (limit) {groups.set(limit,[...(groups.get(limit)??[]),ext]);}
  return groups;
},new Map<number,Array<string>>()));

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
  const [restored]=useState(saved);
  const [folder, setFolder] = useState(restored?.folder ?? folderId ?? (route.s === 'materials' && route.p.f || INBOX));
  const target = useFolder(folder, []);
  const [items, setItems] = useState<Array<Input>>(restored?.items??[]);
  const [override, setOverride] = useState<boolean|undefined>(restored?.override);
  const [language, setLanguage] = useState(restored?.language??'');
  const [pending, setPending] = useState(0);
  const [adding, setAdding] = useState(false);
  const checking = useRef<AbortController>();
  const alive=useRef(true);
  useLayoutEffect(()=>{
    alive.current=true;
    return ()=>{alive.current=false;checking.current?.abort();};
  },[]);
  useLayoutEffect(()=>{
    function reset() {
      alive.current=false;
      checking.current?.abort();
      onClose();
    }
    window.addEventListener('paper:library-changed',reset);
    return ()=>window.removeEventListener('paper:library-changed',reset);
  },[onClose]);
  const [over, setOver] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(restored?.text??'');
  const text=draft.trim();
  const singleNote=!!text && !items.length && !isLinks(text);
  const needsSettings=items.length>0 || singleNote;
  const settings=useData(needsSettings ? 'settings:wiki:intake' : null,()=>get<KbWikiSettings>('/kb/settings/wiki'));
  const ready=items.filter(item=>!item.error && !item.duplicate);
  const waitingSettings=needsSettings && override===undefined && settings.loading;
  const settingsError=needsSettings && override===undefined && !!settings.error;
  const toWiki=(item:Input)=>item.wiki??override??!!(item.text?settings.data?.auto_add_text:settings.data?.auto_add_files_links);
  const wiki=ready.length ? ready.every(toWiki) : override??!!settings.data?.auto_add_text;
  const mixed=!wiki && ready.some(toWiki);
  const speech=ready.some(item=>item.speech || item.mode && item.mode!=='text');
  const busy=pending>0 || adding;
  const inspect=useCallback(async(rows:Array<Input>)=>{
    const checks=rows.filter(row=>(row.link || row.file?.sha256) && !row.error && !row.duplicate);
    if (!checks.length) {return;}
    setPending(x=>x+1);
    try {
      for (let n=0; n<checks.length && alive.current; n+=4) {
        const updates=await Promise.all(checks.slice(n,n+4).map(async item=>{
          try {return {key:item.key,duplicate:await duplicate(item)};}
          catch {return {key:item.key,error:'Couldn’t check for duplicates.',checkFailure:'duplicate' as const};}
        }));
        if (!alive.current) {return;}
        const byKey=new Map(updates.map(update=>[update.key,update]));
        setItems(list=>list.map(row=>({...row,...byKey.get(row.key)})));
      }
    } finally {if (alive.current) {setPending(x=>x-1);}}
  },[]);
  const addInputs=useCallback(async(rows:Array<Input>)=>{
    if (!rows.length || !alive.current) {return;}
    setItems(list=>list.concat(rows));
    await inspect(rows);
  },[inspect]);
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

  function suspend() {
    if (items.length || text) {
      saved={folder,items,language,override,text:draft};
      toast('Draft kept. Open Add material to continue.');
    }
    onClose();
  }
  function stage(raw: string) {
    const rows = fromText(raw);
    if (!rows.length) {return;}
    if (field.current) { field.current.value = ''; grow(field.current); }
    setDraft('');
    void addInputs(rows);
  }

  function cancel() {
    checking.current?.abort();
    saved=undefined;
    alive.current=false;
    onClose();
  }

  async function add() {
    if (busy || checking.current) {return;}
    if (text && !singleNote) {stage(text);return;}
    if (waitingSettings || settingsError) {return;}
    const queue=singleNote ? fromText(text) : items;
    const valid=queue.filter(row=>!row.duplicate && !row.error);
    if (!valid.length) {return;}
    const controller = new AbortController();
    checking.current = controller;
    setAdding(true);
    try {
      const checks = await embeddedChoices(valid, controller.signal);
      if (controller.signal.aborted) {return;}
      if ([...checks.values()].some(check => check.error || check.video)) {
        setItems(list => list.map(row => {
          const check = checks.get(row.key);
          if (!check) {return row;}
          if (check.error) {return {...row, error: check.error,checkFailure:'link' as const};}
          if (check.video) {return {...row, mode: 'both' as const, keep: modes[2][2]};}
          return {...row, checkedLink: true};
        }));
        return;
      }
      saved=undefined;
      onClose();
      void importItems(queue.map(row=>({...row,wiki:toWiki(row)})), {
        folderId:folder,folder:target?.name || (folder===INBOX?'Inbox':'selected folder'),
        language:language || null,toWiki:override??null,
      }).catch(report);
    } finally {
      checking.current = undefined;
      if (!controller.signal.aborted) {setAdding(false);}
    }
  }
  const total = ready.reduce((sum, item) => sum + (item.size ?? 0), 0);
  return <Dialog title="Add material" hideTitle className="dlg-intake" onClose={cancel}>
    <div className="ai-head"><h3>Add material</h3><button type="button" className="ai-rec" data-act="ai-record" disabled={busy} onClick={() => {
      suspend();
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
        aria-label="Link or any text" value={draft} ref={field} autoFocus disabled={adding}
        onChange={e => { grow(e.currentTarget); setDraft(e.target.value); }}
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
      <div className="ai-drop__row"><details className="ai-formats">
          <summary>Drop files · PDF, DOCX, slides, images, audio, video, MD, TXT</summary>
          {formatGroups.map(([limit,formats])=><div key={limit}>{formats.join(', ')} · {bytes(limit)}</div>)}
        </details>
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
          if (act==='ai-check' && !busy) {
            const next={...item,error:undefined,checkFailure:undefined,checkedLink:false};
            setItems(list=>list.map(row=>row.key===item.key?next:row));
            if (item.checkFailure==='duplicate') {void inspect([next]);}
            else {
              const controller=new AbortController();
              checking.current=controller;
              setAdding(true);
              void embeddedChoices([next],controller.signal).then(result=>{
                if (controller.signal.aborted) {return;}
                const check=result.get(next.key);
                setItems(list=>list.map(row=>row.key!==item.key ? row : check?.error ? {...item,error:check.error} :
                  check?.video ? {...next,mode:'both',keep:modes[2][2]} : {...next,checkedLink:true}));
              }).finally(()=>{checking.current=undefined;if(alive.current){setAdding(false);}});
            }
          }
          if (act==='ai-wiki-row' && !waitingSettings) {
            setItems(list=>list.map(row=>row.key===item.key?{...row,wiki:!toWiki(row)}:row));
          }
          if (act === 'ai-open-dup' && item.duplicate && !busy) {
            suspend();
            go('materials', {m: item.duplicate});
          }
          if (act === 'ai-take') {
            const option = modes.find(([mode]) => mode === button?.dataset.v);
            if (option) {setItems(list => list.map(row =>
              row.key === item.key ? {...row, mode: option[0], keep: option[2]} : row));}
          }
        }}
        dangerouslySetInnerHTML={{__html: itemHTML({id: item.key, name: item.name, kind: item.kind, keep: item.keep,
          retry: !!item.checkFailure, busy, wiki:ready.length>1&&!item.error&&!item.duplicate?toWiki(item):undefined,
          size: item.size ? bytes(item.size) : undefined, dup: item.duplicate, bad: item.error, take: item.mode, video: !!item.mode})}}/>)}
    </ol>
    <div data-role="ai-opts">{needsSettings && <div className="ai-opts">
      <div className="ai-opt"><span>Folder</span>
        <Picker label="Folder" selected={folder} caption={target?.name || 'Inbox'} onPick={setFolder} disabled={adding}/>
      </div>
      <label className="ai-opt ai-opt--sw"><button type="button" className="switch" data-act="ai-wiki" role={mixed?'checkbox':'switch'} aria-checked={mixed?'mixed':wiki}
        disabled={adding || waitingSettings} aria-label="Add to wiki after reading" onClick={() => {
          setOverride(!wiki);
          setItems(list=>list.map(row=>({...row,wiki:undefined})));
        }}/><span>Add to wiki after reading{mixed?' · mixed':''}</span></label>
      {settings.error && <p className="t-meta" role="alert">{settings.error.message}{' '}
        <button type="button" className="btn ghost sm" onClick={settings.reload}>Retry</button></p>}
      {speech && <label className="ai-opt"><span>Spoken language</span>
        <select data-role="ai-lang" aria-label="Spoken language" value={language} disabled={adding}
          onChange={e => setLanguage(e.target.value)}>
          {languageOptions.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select></label>}
    </div>}</div>
    <div className="dialog__foot ai-foot" data-role="ai-foot">
      <span className="ai-sum" role="status">{(busy || waitingSettings) && <AnimalLoader size="inline"/>} {ready.length ? total ? <><b>{bytes(total)}</b> · total size of source files</>
        : ready.length + (ready.length === 1 ? ' material' : ' materials') : busy ? 'Checking materials…' : singleNote ? '1 note' : 'Nothing to add yet'}</span>
      <button type="button" className="btn ghost" data-act="dialog-close" onClick={cancel}>Cancel</button>
      <button type="button" className="btn fill" data-act="ai-add" disabled={busy || (!ready.length && !text) ||
          ((!text || singleNote) && (waitingSettings || settingsError))}
        onClick={() => void add().catch(() => toast('Couldn’t add this material.', 'error'))}>
        {singleNote?'Save note':text?'Add to list':ready.length?'Add '+ready.length:'Add'}
      </button>
    </div>
  </Dialog>;
}

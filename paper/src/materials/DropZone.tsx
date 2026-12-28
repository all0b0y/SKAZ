import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { addMaterial, report, useRoute } from '../core';
import { box as targetHTML } from './reference';
import { attach, native } from './ingestion';
import { SPEECH_EXTENSIONS } from '../../../electron/nativeIntake041/formats';
import { addFiles } from '../composer/files';
import { draftStore } from '../composer/drafts';
import { refItem } from '../composer/references';

type Attach = CustomEvent<{files: Array<File>; draftKey?: string}>;
declare global {
  interface WindowEventMap {
    'paper:attach-files': Attach;
  }
}

const speech = new Set<string>(SPEECH_EXTENSIONS);
/** The agent reads files itself. Sound has to become text first, so a recording goes through Materials. */
async function give(files: Array<File>, key: string) {
  const store = draftStore(key);
  const recordings = files.filter(file => speech.has(/\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? ''));
  await Promise.all([
    recordings.length < files.length ? addFiles(store, files.filter(file => !recordings.includes(file))) : undefined,
    recordings.length ? native().droppedMaterialFiles(recordings).then(async batch => {
      await store.load();
      await attach(batch, items => store.edit(old => {
        const added = items.filter(item => !old.refs.some(r => r.attachment && r.id === item.id))
          .map(item => ({...refItem('material', item.id, item.title), attachment:true}));
        return added.length ? {...old, refs:[...old.refs, ...added], textOnly:false} : old;
      }));
    }) : undefined,
  ]);
}

type Box = {top: number; left: number; width: number; height: number};
type Zones = {chat?: Box; library: Box; frame: DOMRect; scale: number; count: number};
type Point = {x: number; y: number; chat: boolean};

function measure(count: number): Zones | undefined {
  const app = document.querySelector<HTMLElement>('.kb-app');
  const main = document.querySelector('.kb-main')?.getBoundingClientRect();
  if (!app || !main) {return;}
  const frame = app.getBoundingClientRect();
  const scale = frame.width / app.offsetWidth || 1;
  const field = document.querySelector<HTMLElement>('.kb-main .cmp')?.getBoundingClientRect();
  const chat = field?.height ? {
    top: (field.top - frame.top) / scale - 8, left: (field.left - frame.left) / scale - 8,
    width: field.width / scale + 16, height: field.height / scale + 16,
  } : undefined;
  const top = (main.top - frame.top) / scale;
  const space = chat ? chat.top + 8 - top : main.height / scale;
  const width = Math.min(chat ? 420 : 520, Math.max(100, main.width / scale - 24));
  const height = chat ? Math.min(220, space * 0.42) : 260;
  return {chat, frame, scale, count, library: {width, height,
    left: (main.left - frame.left + main.width / 2) / scale - width / 2, top: top + (space - height) / 2}};
}

function point(e: DragEvent, zones: Zones): Point {
  const x = (e.clientX - zones.frame.left) / zones.scale;
  const y = (e.clientY - zones.frame.top) / zones.scale;
  const c = zones.chat;
  return {x, y, chat: !!c && x > c.left - 40 && x < c.left + c.width + 40 && y > c.top - 56 && y < c.top + c.height + 40};
}

function Target({box, chat, on}: {box: Box; chat?: boolean; on: boolean}) {
  const target = targetHTML(chat ? 'chat' : 'lib', {l: box.left, t: box.top, w: box.width, h: box.height},
    chat ? 'Attach to this chat' : 'Add to the library',
    chat ? 'Sent with your next message, not added to the library' : 'Choose the folder and what to keep', on);
  return <div style={{display: 'contents'}} dangerouslySetInnerHTML={{__html: target}}/>;
}

export function DropZone() {
  const route = useRoute();
  const [overlay, setOverlay] = useState<{zones: Zones; pointer: Point}>();
  const current = useRef(route);
  useLayoutEffect(() => { current.current = route; }, [route]);
  useEffect(() => {
    let zones: Zones | undefined;
    let timer = 0;
    function close() {
      clearTimeout(timer);
      if (zones) {setOverlay(undefined);}
      zones = undefined;
    }
    function over(e: DragEvent) {
      if (!e.dataTransfer?.types.includes('Files')) {return;}
      e.preventDefault();
      if (document.querySelector('.pop,.scrim')) { close(); return; }
      e.dataTransfer.dropEffect = 'copy';
      zones ??= measure(Math.max(1, e.dataTransfer.items.length));
      if (!zones) {return;}
      setOverlay({zones, pointer: point(e, zones)});
      clearTimeout(timer);
      timer = window.setTimeout(close, 750);
    }
    function fieldKey() {
      const {s, p} = current.current;
      return document.querySelector<HTMLElement>('.cmp[data-draft-key]')?.dataset.draftKey ??
        (s === 'chats' ? p.c || 'new' : 'beside');
    }
    function drop(e: DragEvent) {
      if (!e.dataTransfer?.types.includes('Files')) {return;}
      e.preventDefault();
      const files = Array.from(e.dataTransfer.files);
      const pointer = zones && point(e, zones);
      close();
      if (!files.length || !pointer || document.querySelector('.pop,.scrim')) {return;}
      if (pointer.chat) {
        void give(files, fieldKey()).catch(report);
      } else {
        const {s, p} = current.current;
        addMaterial(s === 'materials' ? p.f : undefined, files);
      }
    }
    function leave(e: DragEvent) {
      if (!e.relatedTarget && !e.clientX && !e.clientY) {close();}
    }
    function handleAttach(e: Attach) {
      void give(e.detail.files, e.detail.draftKey ?? fieldKey()).catch(report);
    }
    window.addEventListener('dragenter', over);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragend', close);
    window.addEventListener('drop', drop);
    window.addEventListener('paper:attach-files', handleAttach);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('dragenter', over);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragend', close);
      window.removeEventListener('drop', drop);
      window.removeEventListener('paper:attach-files', handleAttach);
    };
  }, []);
  if (!overlay) {return null;}
  const {zones, pointer} = overlay;
  return <div className="d9" aria-hidden="true">
    <div className="d9-cv" style={{background: 'radial-gradient(circle, color-mix(in srgb,var(--kb-text) 16%,transparent) 1px, transparent 1.3px) 0 0/16px 16px'}}/>
    {zones.chat && <Target box={zones.chat} chat on={pointer.chat}/>}
    <Target box={zones.library} on={!pointer.chat}/>
    <div className="d9-g" style={{transform: `translate(${pointer.x + 16}px,${pointer.y + 14}px)`}}>
      {Array.from({length: Math.min(zones.count, 3)}, (_, i) => <i key={i}/>)}
      <span className="d9-g__n">{zones.count}</span>
    </div>
  </div>;
}

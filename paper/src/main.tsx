import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PropsWithChildren } from 'react';
import {createPortal} from 'react-dom';
import {activate, mount, waiting} from './reference/shell';
import { createRoot } from 'react-dom/client';
import type { BackendStatus, KbLibrary, KbNotificationFeed } from './types';
import {
  api, addMaterial, Aside, closeIntake, closeReader, get, go, Icon, invalidate, mark,
  navigationPainted, report, send, Toast, useData, useIntake, useLook, useReader, useRoute,
} from './core';
import type { Section } from './core';
import {isElement,slot} from './shared/dom';
import {AnimalLoader, LoaderAppearance, LoadingOverlay} from './shared/AnimalLoader';
import { Recorder } from './recording/Recorder';
import { useReopen } from './shared/reopen';
import { refreshCached } from './shared/network';
import type { PaperChatChange } from '../../electron/paperContract';

const loadChats = () => import('./chats');
const screens = {
  chats: lazy(loadChats),
  materials: lazy(() => import('./materials')),
  wiki: lazy(() => import('./wiki')),
  graph: lazy(() => import('./graph')),
  study: lazy(() => import('./study')),
  explore: lazy(() => import('./explore')),
  settings: lazy(() => import('./settings')),
  notifications: lazy(() => import('./inbox')),
};
function isSection(id:string):id is Section {return Object.hasOwn(screens,id);}
const Intake = lazy(() => import('./materials/Intake'));
const IntakeTools = lazy(async () => {
  const {IntakeTray, DropZone} = await import('./materials/Intake');
  return {default: () => <><IntakeTray/><DropZone/></>};
});
const Reader = lazy(() => import('./wiki/Reader'));
const Palette = lazy(() => import('./search/Palette'));
const Setup = lazy(() => import('./settings/Onboarding'));
function Loading({boot=false}:{boot?:boolean}) {
  return <AnimalLoader size="page" aria-label="Loading SKAZ" eager={boot}/>;
}

class Boundary extends Component<PropsWithChildren,{failed:boolean}> {
  state = {failed:false};
  static getDerivedStateFromError() { return {failed:true}; }
  render() {
    return this.state.failed ?
      <div className="empty" role="alert"><h3>This view couldn’t open</h3>
        <button type="button" className="btn line" onClick={() => this.setState({failed:false})}>Try again</button>
      </div> : this.props.children;
  }
}

function Overlays({target}: {target: ReturnType<typeof useReader>}) {
  const intake = useIntake();
  return <>
    <Suspense fallback={null}><IntakeTools/></Suspense>
    {intake && <Suspense fallback={<LoadingOverlay/>}><Intake {...intake} onClose={closeIntake}/></Suspense>}
    {target && <Aside onClose={closeReader}>
      <Suspense fallback={<Loading/>}><Reader key={target.citations ? 'sources' : target.kind+target.id} {...target} onClose={closeReader} aside/></Suspense>
    </Aside>}
  </>;
}

function Recovery({library,retry}:{library:KbLibrary;retry:()=>void}) {
  async function reconnect(change:boolean) {
    const path = change ? await api.chooseStorageRoot?.() : null;
    if (change && !path) {return;}
    await send('POST',change?'/kb/library':'/kb/library/retry',change ? {path}:undefined);
    invalidate('');
    retry();
  }
  return <div className="empty">
    <Icon name="folder-open" size={40}/>
    <h3>Library unavailable</h3><p>{library.reason || library.root}</p>
    <div className="paper-row">
      <button type="button" className="btn line" onClick={() => void reconnect(true).catch(report)}>Choose folder…</button>
      <button type="button" className="btn fill" onClick={() => void reconnect(false).catch(report)}>Try again</button>
    </div>
  </div>;
}

let firstPaint = true;
function Current() {
  const route = useRoute();
  const Screen = screens[route.s];
  return <Boundary key={route.s}><Suspense fallback={<Loading/>}>
    <Screen/><Painted/>
  </Suspense></Boundary>;
}
function Painted() {
  const route = useRoute();
  useLayoutEffect(() => {
    const id = requestAnimationFrame(() => {
      if (firstPaint) {
        performance.mark('paper-ready');
        mark('ready',performance.now());
        firstPaint=false;
      }
      else {navigationPainted();}
    });
    return () => cancelAnimationFrame(id);
  },[route]);
  return null;
}

function App() {
  const {s} = useRoute();
  const look = useLook();
  const themeSource = look.systemTheme ? 'system' : look.theme;
  useLayoutEffect(() => {
    void window.skazPaper.setTheme(themeSource).catch(report);
  }, [themeSource]);
  useLayoutEffect(() => {
    void window.skazPaper.setPreference('glass',look.glass).catch(report);
  }, [look.glass]);
  useLayoutEffect(() => {
    if (s === 'chats') {void Promise.resolve().then(() => window.skazPaper.warmup()).catch(() => undefined);}
  }, [s]);
  const target = useReader();
  const [sideOpen,setSide] = useState(true);
  const [narrow,setNarrow] = useState(false);
  const sourceOpen = s === 'chats' && !!target?.citations;
  useLayoutEffect(() => {
    if (!sourceOpen) {return;}
    const media = matchMedia('(width < 1500px)');
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener('change',update);
    return () => media.removeEventListener('change',update);
  },[sourceOpen]);
  const folded = sourceOpen && narrow;
  const side = sideOpen && !folded && s !== 'graph';
  const toggleSide = useCallback(() => {
    if (s === 'graph') {return;}
    if (folded) {closeReader(); setSide(true);}
    else {setSide(open => !open);}
  },[folded,s]);

  const [search,showSearch] = useState(false);
  const [status,setStatus] = useState<BackendStatus>({phase:'starting'});
  const [fullscreen,setFullscreen] = useState(false);
  useLayoutEffect(() => {

    let nativeHidden = false;
    const visibility = () => {
      const state = document.documentElement.dataset;
      const hidden = String(nativeHidden || document.hidden);
      if (state.hidden === hidden) {return;}
      state.hidden = hidden;
      document.dispatchEvent(new Event('paper-visibility'));
    };
    const offHidden = window.skazPaper.onHidden(hidden => { nativeHidden = hidden; visibility(); });
    visibility();
    document.addEventListener('visibilitychange',visibility);
    performance.mark('paper-shell');
    // Load the default section while the local backend opens the library.
    void loadChats().catch(report);
    mark('shell',performance.now());
    let ignore = false;
    const unsubscribe = api.onBackendStatus(next => {
      ignore = true;
      if (next.phase !== 'ready') {invalidate('library');}
      setStatus(next);
    });
    void api.getBackendStatus().then(next => { if (!ignore) {setStatus(next);} }, () => {
      if (!ignore) {setStatus({phase:'error'});}
    });
    const full = api.onFullScreen?.(setFullscreen);
    const session = window.skazPaper.onSession(()=>{
      invalidate('agents:');
      invalidate('chats:');
    });
    return () => { ignore=true; unsubscribe(); full?.(); session(); offHidden(); document.removeEventListener('visibilitychange',visibility); };
  },[]);
  const {data:library,error,reload,loading} = useData(status.phase==='ready'?'library':null, () => get<KbLibrary>('/kb/library'));
  const ready = status.phase==='ready' && library?.state==='ready';
  const libraryId = ready ? library.library_id ?? null : null;
  useEffect(() => {
    if (!libraryId) {return;}
    let catalogTimer: number | undefined;
    const release = api.onBbChanged?.((id, _text, changes?: ReadonlyArray<PaperChatChange>) => {
      if (!changes?.includes('background')) {return;}
      const background = refreshCached('chats:thread:' + id, async () => {
        const {readConversation} = await import('./chats/model');
        const response = await readConversation(id);
        if (response.kind === 'snapshot' && response.chat.id !== id) {throw new Error('The requested conversation could not be verified.');}
        return response;
      });
      if (!background) {return;}
      for (const kind of ['interactions','product','queue','usage']) {
        invalidate('chats:' + kind + ':' + id, 'watch');
      }
      invalidate('chats:usage:' + id + ':parts', 'watch');
      catalogTimer ??= window.setTimeout(() => {
        catalogTimer = undefined;
        invalidate('chats:catalog');
      }, 16);
    });
    return () => {release?.(); window.clearTimeout(catalogTimer);};
  }, [libraryId]);
  useReopen(libraryId, look.restore);
  const previousLibrary = useRef(libraryId);
  useLayoutEffect(() => {
    if (previousLibrary.current && previousLibrary.current !== libraryId) {
      window.dispatchEvent(new CustomEvent('paper:library-changed', { detail: libraryId }));
    }
    previousLibrary.current = libraryId;
  }, [libraryId]);
  const indexing = useRef(false);
  useEffect(() => {
    if (!ready || loading || error) {return;}
    if (library.indexing) {
      indexing.current = true;
      const timer = setTimeout(reload, 750);
      return () => clearTimeout(timer);
    }
    if (indexing.current) {
      indexing.current = false;
      for (const prefix of ['materials:', 'wiki:', 'folders:', 'study:', 'reader:', 'explore:', 'notifications:', 'chats:', 'agents:']) {
        invalidate(prefix);
      }
    }
  }, [ready, library, loading, error, reload]);
  const closeSearch = useCallback(() => showSearch(false), []);
  useEffect(() => {
    if (!ready) {return;}
    const shortcuts = (e:KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !(e.metaKey||e.ctrlKey)) {return;}
      if (document.querySelector('.scrim') && !search) {return;}
      if (e.code==='KeyK') {showSearch(open=>!open);}
      else if (e.code==='Comma') { showSearch(false); go('settings'); }
      else if (e.code==='KeyN' && !e.shiftKey && !e.altKey) { showSearch(false); go('chats'); }
      else if (e.code==='KeyI' && !e.shiftKey && !e.altKey) { showSearch(false); addMaterial(); }
      else if (e.code==='Backslash') {toggleSide();}
      else {return;}
      e.preventDefault();
    };
    document.addEventListener('keydown',shortcuts);
    return () => document.removeEventListener('keydown',shortcuts);
  },[ready,search,toggleSide]);

  const failure = status.phase==='error'||status.phase==='stopped';
  const {data:feed} = useData(ready?'notifications:feed':null, () => get<KbNotificationFeed>('/kb/paper/notifications',{limit:1}));
  useLayoutEffect(() => {
    const app = slot('.kb-app');
    Object.assign(app.dataset,{motion:look.motion,side:side?'open':'closed',section:s,fullscreen,ready,
      indexing:!!library?.indexing});
    const panel = slot('.kb-side',app);
    panel.inert=!side;
    panel.setAttribute('aria-hidden',String(!side));
    const toggle = app.querySelector<HTMLButtonElement>('[data-act=side-toggle]');
    if (toggle) {
      toggle.disabled = s === 'graph';
      toggle.setAttribute('aria-expanded',String(side));
    }
    activate(s,ready,feed?.unread ?? 0);
  },[look.motion,s,fullscreen,ready,side,feed,library?.indexing]);
  useEffect(() => {
    const onWait = (e:Event) => waiting('detail' in e && e.detail===true);
    const onClick = (e:Event) => {
      if (!isElement(e.target)) {return;}
      const button=e.target.closest<HTMLButtonElement>('button[data-act]');
      if (!button || button.disabled) {return;}
      if (button.dataset.rail && isSection(button.dataset.rail)) {go(button.dataset.rail);}
      else if (button.dataset.act==='side-toggle') {toggleSide();}
      else if (button.dataset.act==='palette') {button.focus({preventScroll:true});showSearch(true);}
      else if (button.dataset.act==='add-material') {addMaterial();}
    };
    const controls = document.querySelectorAll('.kb-titlebar,.kb-rail');
    controls.forEach(node=>node.addEventListener('click',onClick));
    window.addEventListener('paper:waiting',onWait);
    return () => {
      controls.forEach(node=>node.removeEventListener('click',onClick));
      window.removeEventListener('paper:waiting',onWait);
    };
  },[toggleSide]);
  return <LoaderAppearance.Provider value={look}>
    {createPortal(<Recorder ready={ready}/>, recorder)}
    {ready ? <Current/> : failure || error ?
          <div className="empty" role="alert">
            <h3>SKAZ couldn’t open your library</h3><p>{status.detail ?? error?.message}</p>
            <button type="button" className="btn fill" onClick={()=> failure ? void api.restartBackend?.().catch(report) : reload()}>Try again</button>
          </div> : library?.state==='unavailable' ? <Recovery library={library} retry={reload}/>
          : library?.state==='not_configured' ? <Suspense fallback={<Loading boot/>}><Setup onDone={reload}/></Suspense>
          : <Loading boot/>}
    {ready && createPortal(<Boundary><Overlays target={target}/></Boundary>,frame)}
    {ready && search && <Suspense fallback={<LoadingOverlay/>}><Palette onClose={closeSearch}/></Suspense>}
    {createPortal(<Toast/>,frame)}
  </LoaderAppearance.Provider>;
}
mount(slot('#app'));
const frame=slot('.kb-app');
const recorder=slot('#kb-rec');
const root=createRoot(slot('.kb-main .view'));
root.render(<App/>);
if(import.meta.hot){import.meta.hot.dispose(()=>root.unmount());}
function loadMotion(){
  if(document.documentElement.dataset.motion==='calm'){ return; }
  // The dev server evaluates the supplied UMD directly. Rollup exposes it as default.
  void import('./reference/vendor/motion.umd.js').then(module=>{
    if(!('Motion' in window) && 'default' in module){Object.assign(window,{Motion:module.default});}
  }).catch(()=>{ /* The HTML object also supports an instant transition. */ });
}
requestIdleCallback(loadMotion);

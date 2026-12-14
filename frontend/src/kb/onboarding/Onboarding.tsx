import { useEffect, useId, useRef, useState } from 'react';
import { isElement } from '../../lib/isDom';
import type { ReactNode } from 'react';
import { useReducedMotion } from '../ui/motionLevel';
import { PaperControls } from '../ui/Controls';
import { PaperIcon } from '../paper/Icon';
import { EngineBadge } from '../ui/EngineBadge';
import { ease, stagger } from '../paper/stagger';
import { PaperDemo, WelcomeArt } from './PaperDemo';
import { Button, Modal, PathText } from '../ui';

import { useAgents, usePrefs, useLibrary, useServices, useSettings } from '../state/context';
import type { KbAgents, KbKeys, KbSpeechSettings } from '../../api/kb/types.gen';
import { NewCardsRow } from '../study/StudySettingsRow';
import { DefaultAgentRow, WikiLanguageRow, WikiSwitchRow } from '../settings/LiveRows';
import { ObsidianRow } from '../document/fileActions';
import { AgentCards } from '../settings/AgentCard';
import { AgentRow } from '../settings/LiveRows';
import { AsrRow, KeyRow, LocalWhisperRow, SonioxConsentRow, SpeechLanguagesRow, TranslationRow } from '../settings/LiveRows';
import { LibraryPlace, useLibraryChoice } from './LibraryStep';
import { StepArt } from './StepArt';
import type { SummaryTone } from './StepArt';

export const STEPS = ['lang', 'agent', 'library', 'speech', 'summary'] as const;
export type Step = (typeof STEPS)[number];
const SHORT: ReadonlyArray<Step> = ['agent', 'summary'];
const LABELS: Record<Step, string> = {
  lang: 'Ask', agent: 'Who answers', library: 'Your sources', speech: 'Listen & remember', summary: 'Ready',
};
const TITLE:Record<Step,[string,string]>={
  lang:['Ask your library','Questions go to an agent that reads your papers, not the whole internet. Answers cite the page.'],
  agent:['Choose who answers','SKAZ works with the agents you already use. Sign in to one; the rest can wait.'],
  library:['Bring your sources','Everything stays in one folder you own. Nothing is uploaded unless you say so.'],
  speech:['Listen and remember','Record lectures, then keep what matters with short daily cards.'],
  summary:['You are set','Here is what SKAZ will use. You can change any of it in Settings.'],
};
function TourRow({label,hint,children,wide=false}:{label:string;hint?:string;children:ReactNode;wide?:boolean}){
  return <div className={'set-row'+(wide?' is-wide':'')}><div className="set-row__l"><b>{label}</b>{hint&&<small>{hint}</small>}</div><div className="set-row__c">{children}</div></div>;
}

export interface StatusLine {
  label: string;
  tone: SummaryTone;
  text: string;
}

type SummaryLibrary = { state: string; root: string | null } | null;
type SummarySpeech = { settings: KbSpeechSettings | null; keys: KbKeys | null };

function buildSummaryLines(
  library: SummaryLibrary,
  agents: KbAgents | null,
  speech: SummarySpeech = { settings: null, keys: null },
): [StatusLine, StatusLine, StatusLine] {
  const lib: StatusLine = library?.state === 'ready'
    ? { label: 'Library', tone: 'ok', text: library.root ?? 'Connected' }
    : library?.state === 'unavailable'
      ? { label: 'Library', tone: 'err', text: 'Folder unavailable — see Settings → Storage' }
      : { label: 'Library', tone: 'warn', text: 'Not connected — choose a place in Settings → Storage' };
  const ready = agents?.agents.filter((a) => a.state === 'ready') ?? [];
  const chosen = agents?.agents.find((a) => a.id === agents.default);
  const agent: StatusLine = !agents
    ? { label: 'Chat and wiki', tone: 'warn', text: 'Agents couldn’t be checked — see Settings → Agents & models' }
    : chosen?.state === 'ready'
      ? { label: 'Chat and wiki', tone: 'ok', text: `${chosen.name}${chosen.version ? ` ${chosen.version}` : ''}` }
      : ready.length
        ? { label: 'Chat and wiki', tone: 'ok', text: ready.map((a) => a.name).join(', ') }
        : { label: 'Chat and wiki', tone: 'warn', text: 'No agent is connected — chat and wiki wait for one' };
  const sp = speech.settings;
  const soniox = speech.keys?.providers.find((p) => p.id === 'soniox');
  const rec: StatusLine = !sp
    ? { label: 'Speech recognition', tone: 'warn', text: 'Not checked' }
    : sp.provider === 'soniox'
      ? !(soniox?.configured && soniox.valid !== false)
        ? { label: 'Speech recognition', tone: 'warn', text: 'Soniox — no working key yet' }
        // Without the consent nothing is sent, so recordings can't start: not "ready" (QA A12).
        : !sp.cloud_consent
          ? { label: 'Speech recognition', tone: 'warn', text: 'Soniox — sending audio isn’t allowed yet' }
          : { label: 'Speech recognition', tone: 'ok', text: 'Soniox' }
      : sp.local_model.state === 'ready'
        ? { label: 'Speech recognition', tone: 'ok', text: 'On this computer' }
        : { label: 'Speech recognition', tone: 'warn', text: 'On this computer — the model isn’t downloaded yet' };
  return [rec, agent, lib];
}

/** Honest first-launch summary: only what real answers say is ready gets a check. */
export function summaryLines(library: SummaryLibrary, agents: KbAgents | null = null, speech?: SummarySpeech): Array<StatusLine> {
  return buildSummaryLines(library, agents, speech);
}

export function Onboarding({ open, onFinish }: { open: boolean; onFinish: () => void }) {
  const stepView = useRef<HTMLDivElement>(null);
  const [path, setPath] = useState<'welcome' | 'tour' | 'short'>('welcome');
  const [index, setIndex] = useState(0);
  useEffect(() => { stepView.current?.focus({ preventScroll: true }); }, [path, index]);
  const steps: ReadonlyArray<Step> = path === 'short' ? SHORT : STEPS;
  const step = steps[index] ?? 'summary';
  const start = (route: 'tour' | 'short') => { setIndex(0); setPath(route); };
  const library = useLibrary((s) => s.library);
  const choice = useLibraryChoice();
  const titleId = useId();
  const agents = useAgents((s) => s.agents);
  const speechSettings = useSettings((s) => s.speech.value);
  const keys = useSettings((s) => s.keys.value);
  const { settings, ui, prefs,bridge, agents:agentStore } = useServices();
  useEffect(()=>{if(open&&step==='agent'&&!bridge.bbProvider){agentStore.getState().autoCheck('open');}},[agentStore,open,step,bridge]);
  const animals=usePrefs(s=>s.animals);
  const still=useReducedMotion();
  const dir=useRef(1);
  const changing=useRef(false);
  const go=(to:number)=>{
    if(changing.current || to===index || choice.busy){return;}
    dir.current=Math.sign(to-index);
    const old=stepView.current?.querySelector('.o50-step');
    const finish=()=>{changing.current=false;setIndex(to);};
    if(!still&&old?.animate){
      changing.current=true;
      old.animate([{opacity:1,transform:'none'},{opacity:0,transform:`translateX(${-dir.current*30}px)`,filter:'blur(3px)'}],
        {duration:160,easing:'ease-in',fill:'forwards'}).finished.then(finish,finish);
    }else{finish();}
  };
  useEffect(()=>{
    const box=stepView.current;
    if(!box||still||path==='welcome'){return;}
    box.querySelector('.o50-step')?.animate?.([{opacity:0,transform:`translateX(${dir.current*40}px)`,filter:'blur(4px)'},{opacity:1,transform:'none',filter:'blur(0)'}],{duration:380,easing:ease});
    stagger(box,'.o50-r .set-row,.o50-r .o50-sum li',6,.04,8,2);
  },[index,path,still]);
  useEffect(() => {
    if (!open) {
      return;
    }
    void settings.getState().loadSpeech();
    void settings.getState().loadWiki();
    void settings.getState().loadKeys();
  }, [open, settings]);

  const next = () => go(Math.min(steps.length-1,index+1));
  const back = () => {
    if (index === 0) { setPath('welcome'); }
    else { go(index-1); }
  };
  const lines = buildSummaryLines(library, agents, { settings: speechSettings, keys });
  const libReady = library?.state === 'ready';

  const primary = async () => {
    if (step === 'summary') { onFinish(); return; }
    if (step === 'library' && !libReady) {
      if (await choice.connect()) {
        next();
      }
      return;
    }
    next();
  };
  const signed=agents?.agents.filter(a=>a.state==='ready')??[];
  const primaryLabel=step==='summary'?'Start using SKAZ':step==='agent'&&!signed.length?'Later':step==='library'&&!libReady?'Create library':'Next';
  const welcome=path==='welcome';
  const list=bridge.bbProvider?(['codex','hermes','opencode'] as const):agents?.agents.map(a=>a.id);
  const add=async()=>{
    if(libReady||await choice.connect()){ui.getState().setAddMaterialOpen(true);}
  };
  return <Modal open={open} onClose={onFinish} title="Welcome to SKAZ" bare scrim="strong" dismissOnScrim={false}
      dismissOnEscape={!choice.busy} className="o50-shell" testId="onboarding" pane="onboarding">
    <PaperControls.Provider value={true}><div className="o50" ref={stepView} tabIndex={-1} onKeyDown={event=>{
      if (event.defaultPrevented||event.altKey||event.metaKey||event.ctrlKey||choice.busy||
          isElement(event.target)&&event.target.closest('input,textarea,select,[role=radio],[contenteditable=true]')){return;}
      if(welcome){if(event.key==='Enter'&&event.target===event.currentTarget){start('tour');}return;}
      if(event.key==='ArrowLeft'){event.preventDefault();back();}
      if(event.key==='ArrowRight'){event.preventDefault();next();}
    }}>
    <header className="o50-top" hidden={welcome}><span className="o50-brand">SKAZ</span>
      <div className="o50-bar"><div className="o50-seg seg" role="tablist" aria-label="Setup steps">
        {steps.map((s,i)=><button key={s} role="tab" data-step={s} aria-selected={i===index} aria-label={path==='short'&&s==='agent'?'Sign in':LABELS[s]} data-done={i<index?'':undefined}
          disabled={choice.busy} onClick={()=>go(i)}><span className="tnum">{i+1}</span>{path==='short'&&s==='agent'?'Sign in':LABELS[s]}</button>)}
      </div></div>
      <button className="btn ghost sm" disabled={choice.busy} onClick={()=>path==='tour'?onFinish():start('tour')}>{path==='tour'?'Skip the tour':'Take the tour'}</button>
    </header>
    <div className="o50__in">{welcome?<div className="o50-w">
      <WelcomeArt/><h1>Welcome to SKAZ</h1>
      <p>A study notebook that reads your sources with you. A short tour sets it up as you go — about two minutes.</p>
      <div className="o50-w__acts"><button className="btn fill lg" autoFocus aria-label="Show me how" onClick={()=>start('tour')}>Show me how<kbd>↵</kbd></button>
        <button className="btn line lg" onClick={()=>start('short')}>Skip — just sign in</button></div>
      <small className="o50-w__f">Nothing is sent anywhere until you choose an agent.</small>
    </div>:<>
      <div className="o50-step" key={step} role="group" aria-labelledby={titleId} data-step={step}>
        <div className="o50-l" data-art={step} data-still={!!still}><PaperDemo step={step}/></div>
        <div className="o50-r"><h2 id={titleId}>{TITLE[step][0]}</h2><p className="o50-lead">{TITLE[step][1]}</p>
        {step==='lang'&&<div className="set-list">
          <TourRow label="I write in"><span>English</span></TourRow>
          <TourRow label="Wiki language" hint="Original terms stay in brackets"><WikiLanguageRow/></TourRow>
          <TourRow label="Speech languages" wide><SpeechLanguagesRow labelledBy={titleId}/></TourRow>
          <TourRow label="Default translation"><TranslationRow optionPrefix="into "/></TourRow>
        </div>}
        {step==='agent'&&<>
          <div className="set-list o50-agents">{!list&&<AgentCards/>}{list?.map(id=><div className="set-row" data-agent={id} key={id}>
            <div className="set-row__l a50__who"><EngineBadge engine={id}/><span><b>{agents?.agents.find(a=>a.id===id)?.name??({codex:'Codex',hermes:'Hermes Agent',claude_code:'Claude Code',opencode:'OpenCode'})[id]}</b></span></div>
            <div className="set-row__c"><AgentRow engine={id}/></div></div>)}
            {agents&&<TourRow label="Who answers" wide><DefaultAgentRow label="Who answers"/></TourRow>}
          </div><p className="o50-note">One agent is enough to start. Others can wait.</p>
          <div className="set-list o51-keys"><TourRow label="OpenRouter key" hint="Optional · other models for Hermes Agent and OpenCode, and for wiki jobs if you choose. Kept in the system keychain." wide><KeyRow provider="openrouter" inline/></TourRow></div>
        </>}
        {step==='library'&&<div className="set-list">
          <LibraryPlace base={choice.base} setBase={choice.setBase} error={choice.error}/>
          {libReady&&<TourRow label="Open it in Obsidian too" hint="The folder works as a vault"><ObsidianRow/></TourRow>}
          <TourRow label="New files go into the wiki" hint="Or add them one by one"><WikiSwitchRow field="auto_add_files_links" label="New files go into the wiki"/></TourRow>
          <TourRow label="Add your first material"><button className="btn line sm" disabled={choice.busy} onClick={()=>void add()}>Choose files…</button></TourRow>
        </div>}
        {step==='speech'&&<div className="set-list">
          <TourRow label="Recognise speech with" hint="Recordings and live translation" wide><AsrRow label="Service"/></TourRow>
          {speechSettings?.provider==='local_whisper'?<TourRow label="Speech model" wide><LocalWhisperRow offerDownload/></TourRow>:<>
            <TourRow label="Soniox API key" wide hint="From your Soniox account. Kept in the system keychain."><KeyRow provider="soniox" inline/></TourRow>
            <TourRow label="Send audio to Soniox" wide><SonioxConsentRow label="Send audio to Soniox"/></TourRow>
          </>}
          <TourRow label="New cards a day" hint="Fewer is fine"><NewCardsRow label="New cards a day"/></TourRow>
          <TourRow label="Animals" hint="On the home screen, empty pages and in Study"><button className="switch" role="switch" aria-label="Animals" aria-checked={animals} onClick={()=>prefs.getState().set({animals:!animals})}/></TourRow>
        </div>}
        {step==='summary'&&<ul className="o50-sum">
          {lines.map(line=><li key={line.label} data-tone={line.tone}><b>{line.label}</b><span>{line.label==='Library'&&line.tone==='ok'?<PathText path={line.text}/>:line.text}</span></li>)}
          <li><b>Keys</b><span>{keys?.providers.filter(p=>p.configured).map(p=>p.id).join(', ')||'None yet — add them later in Settings'}</span></li>
        </ul>}
        </div>
      </div>
      <footer className="o50-nav">{index>0?<button className="btn ghost" disabled={choice.busy} onClick={back}><PaperIcon name="arrow-left"/>Back</button>:<span/>}
        <span className="o50-keys"><kbd>←</kbd><kbd>→</kbd> move · <kbd>esc</kbd> skip</span>
        <div>{(step==='library'&&!libReady||step==='agent'&&signed.length>0||step==='speech')&&<button className="btn ghost" disabled={choice.busy} onClick={next}>Skip</button>}
          <button className="btn fill" disabled={choice.busy} onClick={()=>void primary()}>{primaryLabel}{step!=='summary'&&<PaperIcon name="arrow-right"/>}</button></div>
      </footer>
    </>}</div></div></PaperControls.Provider>
  </Modal>;
}

/** "Library isn't connected" → the library step of first launch, on its own. */
export function LibrarySetupModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const choice = useLibraryChoice();
  const library = useLibrary((s) => s.library);
  const titleId = useId();
  const ready = library?.state === 'ready';
  return (
    <Modal open={open} onClose={onClose} title="Library" bare className="kb-ob kb-ob--single" testId="library-setup" pane="library-setup">
      <div className="kb-ob__body" role="group" aria-labelledby={titleId}>
        <StepArt step="library" />
        <h2 id={titleId} className="kb-ob__title">Where should the library live?</h2>
        <p className="kb-ob__lead">Materials and wiki are plain .md files. The folder can be opened in Obsidian.</p>
        {ready && (
          <p className="kb-ob__small">A new place starts a new, empty library. The current one stays where it is.</p>
        )}
        <LibraryPlace base={choice.base} setBase={choice.setBase} error={choice.error} allowChange />
      </div>
      <footer className="kb-ob__foot">
        <Button onClick={onClose}>Cancel</Button>
        <span className="kb-ob__spacer" />
        <Button variant="fill" busy={choice.busy} disabled={ready && !choice.base}
          onClick={() => { void (async () => { if (await choice.connect()) { onClose(); } })(); }}>
          {ready ? 'Use this place' : 'Create library'}
        </Button>
      </footer>
    </Modal>
  );
}

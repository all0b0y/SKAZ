import { createPortal } from 'react-dom';
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { addMaterial, api, Brand, get, Icon, report, send, toast, useData, useLook } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbLibrary } from '../types';
import { AnimalsOptions, Perch } from '../composer/Animals';
import { isEngine } from '../composer/models';
import { actionLabels, AgentSetup, taskFor } from './AgentSetup';
import { cssVars, elementTarget, Failure, FolderPath, Row, State, Switch, useJob } from './controls';
import { languages } from './catalog';
import { openVault } from './vault';
import { example, playDemo } from './examples';
import { entrance } from './motion';
import { AnswerLanguage, Cards, InterfaceLanguage, saveWiki, Secret, SpeechService, useAnswers, useCards, useKeys, useSpeech, useWiki, Whisper, WikiLanguage } from './options';
import { STEPS, TITLE } from './paperObjects';
import { allAgents, marks, methods, names, statusLabel, statusOf, unsupported, useStatuses } from './providers';

const shortSteps = [['agent', 'Sign in'], ['ready', 'Ready']] as const;
type Step = (typeof STEPS)[number][0];

function Examples({step}: {step: Step}) {
  const look = useLook();
  const box = useRef<HTMLDivElement>(null);
  const [perches,setPerches] = useState<Array<HTMLElement>>([]);
  useLayoutEffect(() => {
    const host = box.current;
    if (!host) {return;}
    host.innerHTML = example(step,look.animals ? look.zoo : []);
    setPerches([...host.querySelectorAll<HTMLElement>('[data-perch]')]);
    return playDemo(step,host,look.motion === 'full');
  }, [step,look.animals,look.zoo,look.motion]);
  return <div className="o50-l" ref={box}>{perches.map((slot,i) => createPortal(
    <Perch kind={slot.dataset.perch} size={Number(slot.dataset.size)} cell={Number(slot.dataset.cell)}
      seed={Number(slot.dataset.seed)}/>, slot, String(i)))}</div>;
}

function Agents() {
  const statuses = useStatuses();
  const [setup,setSetup] = useState<string>();
  return <>
    <Failure {...statuses}/>
    {statuses.loading && !statuses.data && <AnimalLoader size="panel" label="Checking agents…"/>}
    <div className="set-list o50-agents">{allAgents.map(id => {
      const status = statusOf(statuses.data,id);
      const task = taskFor(status);
      return <Fragment key={id}>
        <div className="set-row" data-agent={id}><div className="set-row__l a50__who">
          <Brand name={marks[id]}/><span><b>{names[id]}</b><small>{id === 'claude_code' ? unsupported : methods[id]}</small></span></div>
          <div className="set-row__c"><State tone={status?.health === 'ready' ? 'ok':undefined}>
            {statuses.loading && !status && id !== 'claude_code' ? 'Checking…' : statusLabel(status)}
          </State>
            {task !== 'manage' && <button type="button" className={'btn sm ' + (task === 'signin' ? 'fill':'line')}
              aria-expanded={setup === id} onClick={() => setSetup(setup === id ? undefined : id)}>{actionLabels[task]}</button>}
          </div>
        </div>
        {setup === id && isEngine(id) && <div className="a50-in"><AgentSetup engine={id} onboarding/></div>}
      </Fragment>;
    })}</div>
    <p className="o50-note">One agent is enough to start. Others can wait.</p>
    <div className="set-list o51-keys"><Row label="OpenRouter key" wide hint="Optional for wiki decisions. Encrypted in your SKAZ profile. Agents you select keep working copies.">
      <Secret provider="openrouter"/>
    </Row></div>
  </>;
}

function Speech() {
  const speech = useSpeech();
  const local = speech.data?.provider === 'local_whisper';
  return <><Failure {...speech}/><div className="set-list">
    <Row label="Recognise speech with" hint="Recordings and live translation"><SpeechService tour/></Row>
    <div className="o51-asr" data-for={local ? 'local':'soniox'}>
      {local ? <Row label="Speech model" hint="Whisper · nothing leaves this computer"><Whisper/></Row> :
        <Row label="Soniox API key" hint="Encrypted in your SKAZ profile. Allow cloud speech in Recording & speech before use." wide>
          <Secret provider="soniox"/>
        </Row>}
    </div>
    <Row label="New cards a day" hint="Fewer is fine"><Cards tour/></Row>
    <Row label="Animals" hint="On the home screen, empty pages, in Study and while loading"><AnimalsOptions row="zoo-on"/></Row>
  </div></>;
}

function Summary({folder,obsidian,agents}: {folder:string; obsidian:boolean; agents:Array<string>}) {
  const speech = useSpeech();
  const keys = useKeys();
  const cards = useCards();
  const answers = useAnswers();
  const configured = keys.data?.providers.filter(k => k.configured).map(k => ({openrouter:'OpenRouter', soniox:'Soniox',openai:'OpenAI'})[k.id]);
  const answer = languages.find(([v]) => v === answers.data)?.[1];
  return <ul className="o50-sum">
    <li><b>Languages</b><span>English · answers {answer || 'in your language'}</span></li>
    <li><b>Agents</b><span>{agents.length ? agents.join(', ') : 'None yet — the message field will ask once'}</span></li>
    <li><b>Library</b><span style={{overflowWrap:'anywhere'}}>{folder}{obsidian && ' · Obsidian'}</span></li>
    <li><b>Keys</b><span>{configured?.length ? configured.join(', ') : 'None yet — add them later in Settings'}</span></li>
    <li><b>Study</b><span>{cards.data?.new_per_day ?? '—'} new cards a day · {speech.data?.provider === 'local_whisper' ?
      'speech on this computer' : speech.data?.provider === 'openai' ? 'speech with OpenAI' :
        'speech with Soniox' + (!configured?.includes('Soniox') ? ' (key needed)' : !speech.data?.cloud_consent ? ' (permission needed)' : '')}</span></li>
  </ul>;
}

export default function Onboarding({onDone}: {onDone: () => void}) {
  const look = useLook();
  const [index, setIndex] = useState(-1);
  const surface = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (surface.current) {entrance(surface.current);}
  }, [index]);
  const [short, setShort] = useState(false);
  const [obsidian, setObsidian] = useState(false);
  const [path, setPath] = useState<string>();
  const [files, setFiles] = useState<Array<File>>([]);
  const chooser = useRef<HTMLInputElement>(null);
  const { busy, run } = useJob();
  const ready = index >= 0;
  const list = short ? shortSteps : STEPS;
  const step = list[index]?.[0];
  const library = useData('library', () => get<KbLibrary>('/kb/library'));
  const folder = path || library.data?.suggested_root || '';
  const statuses = useStatuses(ready);
  const agents = allAgents.filter(id => {
    const status = statusOf(statuses.data,id);
    return status?.enabled && status.health === 'ready';
  }).map(id => names[id]);
  const wiki = useWiki();
  const [title,subtitle] = TITLE[step || 'ask'];
  const start = useCallback((brief: boolean) => { setShort(brief); setIndex(0); }, []);
  const skip = useCallback(() => {
    if (step === 'ready') {return;}
    if (!short && !agents.length && ready) {start(true);}
    else { setShort(true); setIndex(1); }
  }, [agents.length,ready,short,start,step]);
  function finish() {
    if (!folder || busy) {return;}
    run(async () => {
      const result = await send<KbLibrary>('POST','/kb/library',{path:path || null});
      if (result.state === 'ready') {
        if (obsidian) {
          try { if (!await openVault()) {toast('Restart Obsidian from Settings → Storage to open this vault.');} }
          catch (error) { report(error); }
        }
        if (files.length) {addMaterial(undefined,files);}
      }
      onDone();
    });
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || document.querySelector('.pop,.scrim') || !elementTarget(e.target)) {return;}
      if (e.key === 'Tab') {
        const dialog = surface.current?.closest('.o50');
        if (!dialog) {return;}
        const controls = [...dialog.querySelectorAll<HTMLElement>('button:enabled,input:enabled,a[href],textarea:enabled,select:enabled')]
          .filter(el => el.tabIndex >= 0 && el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
        const edge = e.shiftKey ? controls[0] : controls.at(-1);
        if (!controls.length || !dialog.contains(e.target) || e.target === edge) {
          e.preventDefault();
          (e.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
        return;
      }
      if (busy || e.target.closest('input,textarea,select,[contenteditable=true]')) {return;}
      if (e.key === 'Escape') { e.preventDefault(); skip(); }
      if (!ready && e.key === 'Enter' && !e.target.closest('button')) { e.preventDefault(); start(false); }
      if (!ready || e.target.closest('.set-seg')) {return;}
      const next = index + (e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0);
      if (next !== index && next >= 0 && next < list.length) {
        e.preventDefault();
        e.target.closest('.o50-seg')?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus();
        setIndex(next);
      }
    }
    document.addEventListener('keydown',key);
    return () => document.removeEventListener('keydown',key);
  }, [busy,index,list.length,ready,skip,start]);
  const host = document.querySelector('.kb-app');
  if (!host) {return null;}
  return createPortal(<section style={{zIndex:40}} className="o50" role="dialog" aria-modal="true" aria-label="Getting started">
    <header className="o50-top" hidden={!ready}><span className="o50-brand">SKAZ</span>
      <div className="o50-bar"><div className="o50-seg seg" role="tablist" aria-label="Steps">{list.map(([id,label],i) =>
        <button type="button" role="tab" key={id} aria-selected={step === id} disabled={busy} data-done={i < index ? '' : undefined}
          onClick={() => setIndex(i)}><span className="tnum">{i+1}</span>{label}</button>)}</div></div>
      <button type="button" className="btn ghost sm" style={{visibility:step === 'ready' ? 'hidden':undefined}} disabled={busy || step === 'ready'} onClick={skip}>Skip the tour</button>
    </header>
    <div className="o50__in" ref={surface}>
      {!step ? <div className="o50-w">
        <div className="o50-w__art">{look.animals && look.zoo.slice(0,4).map((kind,j) =>
          <Perch key={kind} className="o50-w__pet" kind={kind} size={16-j*2} cell={5} seed={j+21} style={cssVars({'--j':j})}/>)}</div>
        <h1>Welcome to SKAZ</h1>
        <p>A study notebook that reads your sources with you. A short tour sets it up as you go — about two minutes.</p>
        <div className="o50-w__acts">
          <button type="button" autoFocus className="btn fill lg" onClick={() => start(false)}>Show me how<kbd>↵</kbd></button>
          <button type="button" className="btn line lg" onClick={() => start(true)}>Skip — just sign in</button>
        </div>
        <small className="o50-w__f">Nothing is sent anywhere until you choose an agent.</small>
      </div> : <>
        <div className="o50-step" data-k={step} key={step}>
          <Examples step={step}/>
          <div className="o50-r"><h2>{title}</h2><p className="o50-lead">{subtitle}</p>
            {step === 'ask' ? <div className="set-list">
              <Row label="I write in"><InterfaceLanguage tour/></Row>
              <Row label="Agents answer in" hint="Sources stay in their own language"><AnswerLanguage tour/></Row>
              <Row label="Wiki language" hint="Original terms stay in brackets"><WikiLanguage tour/></Row>
            </div> : step === 'agent' ? <Agents/> : step === 'sources' ? <div className="set-list">
              <Row label="Library folder" hint="Materials and wiki are plain .md files">
                <FolderPath tour path={folder}/>
                <button type="button" className="btn ghost sm" disabled={!api.chooseStorageRoot || busy} onClick={() => run(async () => {
                  const picked = await api.chooseStorageRoot?.(); if (picked) {setPath(picked);}
                })}>Change</button>
              </Row>
              <Row label="Open it in Obsidian too" hint="The folder works as a vault"><Switch label="Open in Obsidian" value={obsidian} onChange={setObsidian}/></Row>
              <Row label="New files go into the wiki" hint="Or add them one by one">
                <Switch label="New files go into the wiki" value={wiki.data?.auto_add_files_links} disabled={busy || wiki.loading}
                  onChange={auto_add_files_links => run(() => saveWiki({auto_add_files_links}))}/>
              </Row>
              <Row label="Add your first material" hint={files.length ? files.length + ' selected · review after setup' : undefined}>
                <button type="button" className="btn line sm" onClick={() => chooser.current?.click()}>Choose files…</button>
                <input ref={chooser} hidden multiple type="file" onChange={e => setFiles(Array.from(e.target.files ?? []))}/>
              </Row>
            </div> : step === 'study' ? <Speech/> : <Summary folder={folder} obsidian={obsidian} agents={agents}/>}
          </div>
        </div>
        <footer className="o50-nav">
          {index > 0 ? <button type="button" className="btn ghost" disabled={busy} onClick={() => setIndex(index-1)}><Icon name="arrow-left"/>Back</button> : <span/>}
          <span className="o50-keys"><kbd>←</kbd><kbd>→</kbd> move{step !== 'ready' && <> · <kbd>esc</kbd> skip</>}</span>
          <button type="button" className="btn fill" disabled={busy || (step === 'ready' && !folder)}
            onClick={() => step === 'ready' ? finish() : setIndex(index+1)}>
            {step === 'ready' ? 'Start using SKAZ' : step === 'agent' && !agents.length ? 'Later' : 'Next'}{step !== 'ready' && <Icon name="arrow-right"/>}
          </button>
        </footer>
      </>}
    </div>
  </section>, host);
}

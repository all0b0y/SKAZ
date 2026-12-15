import { useCallback, useEffect, useRef, useState } from 'react';
import { Brand, Icon, invalidate, report, toast } from '../core';
import { AGENT_STEPS } from './paperObjects';
import type { BbProviderStatus } from '../types';
import { Failure, Row, State, useJob, useProgress } from './controls';
import { marks, methods, names, providerIdOf, requestProvider, statusLabel, statusOf, useStatuses } from './providers';
import type { Engine } from './providers';

type Task = 'install'|'update'|'signin'|'enable'|'manage';
export function taskFor(status?: BbProviderStatus): Task {
  if (status && !status.enabled) {return 'enable';}
  if (status?.canInstall) {return 'install';}
  if (status?.canUpdate) {return 'update';}
  if (status?.canSignIn) {return 'signin';}
  return 'manage';
}
export const actionLabels = { enable:'Enable', install:'Install', update:'Update', signin:'Sign in', manage:'Manage' };

const controlCodes = new Map([
  ['ArrowUp','\u001b[A'],['ArrowDown','\u001b[B'],['ArrowRight','\u001b[C'],['ArrowLeft','\u001b[D'],
]);

function SetupTerminal({ engine, finish }: {engine: Engine; finish: (ok: boolean) => void}) {
  const providerId = providerIdOf(engine);
  const [lines,setLines] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const output = useRef<HTMLPreElement>(null);
  const cursor = useRef(0);
  const reading = useRef(false);
  const closed = useRef(false);
  const { busy, run } = useJob();
  const read = useCallback(async () => {
    if (reading.current || closed.current) {return;}
    reading.current = true;
    try {
      const result = await requestProvider({action:'signInOutput',providerId,sinceSeq:cursor.current});
      if (closed.current || result.action !== 'signInOutput') {return;}
      const data = result.signIn;
      cursor.current = data.nextSeq;
      if (data.output) {setLines(prev => (prev + data.output).slice(-6000));}
      if (data.status === 'finished' || data.status === 'disconnected') {
        closed.current = true;
        finish(data.status === 'finished' && data.exitCode === 0);
      }
    } catch (error) {
      if (!closed.current) { report(error); finish(false); }
    } finally { reading.current = false; }
  }, [providerId,finish]);
  useEffect(() => {
    closed.current = false;
    void read();
    return () => {
      if (!closed.current) {void requestProvider({action:'cancelSignIn',providerId}).catch(report);}
      closed.current = true;
    };
  },[providerId,read]);
  useEffect(() => {
    if (output.current) {output.current.scrollTop = output.current.scrollHeight;}
  }, [lines]);
  useProgress(true, () => { void read(); }, 1000);
  function write(text: string) {
    run(async () => {
      await requestProvider({action:'signInInput', providerId, input:text});
      void read();
    });
  }
  return <form className="s51-form" onSubmit={e => {
    e.preventDefault();
    if (!input.current || busy) {return;}
    const value = input.current.value;
    input.current.value = '';
    write(value + '\r');
  }}>
    <pre ref={output} style={{whiteSpace:'pre-wrap', overflowWrap:'anywhere', maxHeight:200, overflow:'auto',fontSize:12,userSelect:'text'}}>{lines}</pre>
    <label><span>{names[engine]} sign-in</span>
      <input type="password" autoComplete="off" autoFocus ref={input} readOnly={busy} maxLength={1023}
        aria-label="Sign-in input" placeholder="Use ↑ ↓ or type a reply, then Enter" onKeyDown={e => {
          const value = controlCodes.get(e.key);
          if (!value) {return;}
          e.preventDefault(); e.stopPropagation();
          write(value);
        }}/>
    </label>
    <div className="a50__acts"><button type="submit" className="btn fill sm" disabled={busy}>Enter</button>
      <button className="btn ghost sm" type="button" onClick={() => finish(false)}>Cancel</button></div>
  </form>;
}

export function AgentSetup({engine,back}: {engine: Engine; back?: () => void}) {
  const statuses = useStatuses();
  const status = statusOf(statuses.data,engine);
  const task = taskFor(status);
  const providerId = providerIdOf(engine);
  const { busy, run } = useJob();
  const [running, setRunning] = useState<'signin'|'install'|'update'>();
  const [result, setResult] = useState('');
  const checking = useRef(false);
  const opening = useRef(false);
  useEffect(() => () => {
    // The setup panel can close while the host is still creating its terminal.
    if (opening.current) {void requestProvider({action:'cancelSignIn',providerId}).catch(report);}
  },[providerId]);
  const name = names[engine];
  const kind = running ?? task;
  const title = kind === 'signin' ? 'Sign in to ' + name : actionLabels[kind] + ' ' + name;
  const steps = kind === 'signin' ? AGENT_STEPS.signin({site: engine === 'codex' ? 'chatgpt.com':undefined})
    : kind === 'enable' ? ['Enable','Check it runs'] : kind === 'update' ? AGENT_STEPS.update({name},{next:''}) : AGENT_STEPS.install();
  const active = result ? steps.length : running ? 1 : 0;
  const refresh = useCallback(() => { invalidate('agents:statuses'); invalidate('agents:models:' + providerId); }, [providerId]);
  const finish = useCallback((ok: boolean) => {
    setRunning(undefined);
    if (ok) {setResult('Setup completed');}
    else {toast('Sign-in stopped.');}
    refresh();
  }, [refresh]);
  useProgress(running === 'install' || running === 'update', () => {
    if (checking.current) {return;}
    checking.current = true;
    void requestProvider({action:'installStatus',providerId}).then(reply => {
      if (reply.action !== 'installStatus' || reply.install.status === 'running') {return;}
      setRunning(undefined);
      refresh();
      if (reply.install.status === 'failed') {throw new Error('Installation failed.');}
      setResult(reply.install.status === 'restart_required' ? 'Restart SKAZ' : 'Installed');
    }).catch((error: unknown) => { setRunning(undefined); report(error); }).finally(() => { checking.current = false; });
  });
  function start() {
    run(async () => {
      if (task === 'enable') {
        await requestProvider({action:'setEnabled',providerId,enabled:true});
        refresh();
      } else if (task === 'install' || task === 'update') {
        const response = await requestProvider({action:'install',providerId,kind:task});
        if (response.action === 'install') {setRunning(task);}
      } else if (task === 'signin') {
        opening.current = true;
        try {
          await requestProvider({action:'startSignIn',providerId,consent:true});
          setRunning(task);
        } finally { opening.current = false; }
      } else {refresh();}
    });
  }
  return <div className="a50" data-id={engine} data-kind={kind}>
    {back && <button type="button" className="a50__back" onClick={back}><Icon name="arrow-left"/>Agents</button>}
    <div className="a50__h"><span className="a50__m"><Brand name={marks[engine]}/></span>
      <div><b>{title}</b><small>{kind === 'signin' ? methods[engine] : status?.version}</small></div></div>
    <Failure {...statuses}/>
    <div className="set-list a50__rows">
      {kind === 'signin' && <Row label="Where you sign in" hint={engine === 'codex' ?
        'Continue through Codex. When you ask, Codex sends your questions and relevant material text to OpenAI.' :
        'Continue in the agent’s sign-in prompt. Your chosen provider receives questions and relevant material text when you ask.'}/>}
      {kind === 'manage' ? <Row label={name}><State tone={status?.health === 'ready' ? 'ok':undefined}>{statusLabel(status)}</State></Row>
        : <Row label="Chats" hint="Other agents keep working meanwhile."/>}
      {kind !== 'manage' && <div className="set-row a50__run">
        <ol className="a50__steps">{steps.map((s,n) => <li key={s} data-s={n < active ? 'done' : running && n === active ? 'now':''}><i aria-hidden="true"/><span>{s}</span></li>)}</ol>
        <div className="a50__bar" role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(100 * active / steps.length)}>
          <i style={{transform:'scaleX(' + active / steps.length + ')'}}/></div>
      </div>}
    </div>
    {running === 'signin' ? <SetupTerminal engine={engine} finish={finish}/> :
      <div className="a50__acts">
        {result && <span className="a50__ok"><Icon name="circle-check"/>{result}</span>}
        {!result && <button type="button" className="btn fill sm" disabled={busy || !!running || statuses.loading || !status} onClick={start}>
          {kind === 'signin' ? 'Open sign-in page' : kind === 'update' ? 'Update now' : kind === 'manage' ? 'Refresh' : actionLabels[kind]}
        </button>}
        {back && <button type="button" className="btn ghost sm" onClick={back}>{result ? 'Back to agents':'Not now'}</button>}
      </div>}
  </div>;
}

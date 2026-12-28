import { useCallback, useState } from 'react';
import { Brand, Dialog, go, Icon, invalidate, toast } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { AGENT_STEPS } from './paperObjects';
import type { BbProviderStatus } from '../types';
import { Failure, Row, State, useJob } from './controls';
import { useAgentInstall } from './useAgentInstall';
import { marks, methods, names, providerIdOf, requestProvider, statusLabel, statusOf, useStatuses } from './providers';
import type { Engine } from './providers';
import { addAccount, useAccounts } from './accounts';
import type { AccountList, Provider } from './accounts';
import { AccountForm, PickProvider } from './AccountForm';
import { SignInResult } from './AccountSelection';
import { AccountSignIn } from './DeviceSignIn';
export { AccountSignIn } from './DeviceSignIn';

const updateInstructions = {
  codex:'https://developers.openai.com/codex/cli',
  opencode:'https://opencode.ai/docs/',
  hermes:'https://hermes-agent.nousresearch.com/docs/getting-started/updating',
};

type Task = 'install'|'update'|'signin'|'enable'|'manage';
export function taskFor(status?: BbProviderStatus): Task {
  if (status && (!status.enabled || status.installedCli==='blocked')) {return 'enable';}
  if (status?.canInstall) {return 'install';}
  if (status?.canUpdate) {return 'update';}
  if (status?.canSignIn) {return 'signin';}
  return 'manage';
}
export const actionLabels = { enable:'Enable', install:'Install', update:'Update', signin:'Sign in', manage:'Manage' };

// Before the first library exists, the settings route cannot be displayed.
function SetupAccount({engine,close,signIn}:{
  engine:Engine;close:()=>void;signIn:(provider:Provider)=>void;
}) {
  const accounts=useAccounts();
  const [choice,pick]=useState<Provider>();
  if (!accounts.data) {
    return <Dialog title="Add an account" onClose={close}>
      {accounts.loading && <AnimalLoader size="panel" label="Checking accounts…"/>}
      <Failure {...accounts}/>
      <button type="button" className="btn ghost sm" onClick={close}>Cancel</button>
    </Dialog>;
  }
  const provider=choice ?? (engine==='codex' && accounts.data.providers.find(item=>item.id==='openai'));
  if (!provider) {
    return <PickProvider providers={accounts.data.providers.filter(p=>p.agents.includes(engine))}
      choose={pick} onClose={close}/>;
  }
  if (provider.kind==='signin') {
    return <AccountSignIn provider={provider.id} agent={engine} onClose={close} onSuccess={()=>signIn(provider)}/>;
  }
  return <AccountForm provider={provider} data={accounts.data} initial={engine} onClose={close}/>;
}

type SetupProps = {engine: Engine; back?: () => void; onboarding?:boolean};
export function AgentSetup(props:SetupProps) {
  return <Setup key={props.engine} {...props}/>;
}

function Setup({engine,back,onboarding}: SetupProps) {
  const statuses = useStatuses();
  const status = statusOf(statuses.data,engine);
  const task = taskFor(status);
  const installed = status?.installedCli;
  const providerId = providerIdOf(engine);
  const { busy, run } = useJob();
  const [signing, setSigning] = useState(false);
  const [success,done]=useState<{snapshot:AccountList;provider:string;label:string}>();
  const [key,addKey]=useState(false);
  const name = names[engine];
  const refresh = useCallback(() => {
    invalidate('settings:accounts');
    invalidate('agents:statuses');
    invalidate('agents:models:' + providerId);
  }, [providerId]);
  const needsSetup=!!(status?.canInstall || status?.canUpdate || status?.health==='needs_restart');
  const install=useAgentInstall(providerId,needsSetup,refresh);
  const kind = signing ? 'signin' : install.running ? install.kind : task;
  const title = kind === 'signin' ? 'Sign in to ' + name : install.restart || (installed==='blocked' && !install.running) ?
    'Set up '+name : actionLabels[kind] + ' ' + name;
  const steps = kind === 'signin' ? AGENT_STEPS.signin({site: engine === 'codex' ? 'chatgpt.com':undefined})
    : kind === 'enable' && !installed ? ['Enable','Check it runs'] : [];
  const checkAgain = needsSetup && install.unknown;
  const showAction = !install.progress && !install.restart && (!install.completed || (kind!=='install' && installed!=='blocked'));
  const offerCopy = showAction && !checkAgain && status?.canInstall && (installed==='blocked' || kind==='install');
  const primaryLabel = kind === 'enable' && installed==='blocked' ? 'Use installed '+name :
    kind === 'signin' ? (engine === 'codex' ? 'Sign in with ChatGPT' : 'Add an account') :
    kind === 'install' ? 'Install for SKAZ' : kind === 'update' ? 'Update now' : kind === 'manage' ? 'Refresh' : actionLabels[kind];
  function start(action:Task|'disable'=task) {
    run(async () => {
      if (action === 'enable' || action === 'disable') {
        const enabled = action === 'enable';
        await requestProvider({action:'setEnabled',providerId,enabled,...(enabled && installed==='blocked' && {installedCli:true})});
        refresh();
      } else if (action === 'install' || action === 'update') {
        await install.start(action);
      } else if (action === 'signin') {
        if (engine === 'codex' || onboarding) {setSigning(true);}
        else {go('settings', {tab:'ai', account:'add', agent:engine});}
      } else {refresh();}
    });
  }
  function signedIn({id,label}:Pick<Provider,'id'|'label'>) {
    setSigning(false);
    run(async()=>{
      try {
        const snapshot=await addAccount({provider:id,kind:'signin',agents:[engine]});
        done({snapshot,provider:id,label});
      } catch {toast('The agent finished signing in, but SKAZ couldn’t confirm the account.','error');}
    });
  }
  return <div className="a50" data-id={engine} data-kind={kind}>
    {back && <button type="button" className="a50__back" onClick={back}><Icon name="arrow-left"/>Agents</button>}
    <div className="a50__h"><span className="a50__m"><Brand name={marks[engine]}/></span>
      <div><b>{title}</b><small>{kind === 'signin' ? methods[engine] : status?.version}</small></div></div>
    <Failure {...statuses}/>
    <div className="set-list a50__rows">
      {installed && showAction && <Row label={'Installed '+name} hint="SKAZ can run the program on this computer with a separate sign-in. Permission applies only to this SKAZ profile.">
        {installed==='allowed' && <button type="button" className="btn line sm" disabled={busy || signing}
          onClick={()=>start('disable')}>Stop using installed {name}</button>}
      </Row>}
      {offerCopy && <Row label="Install for SKAZ"
        hint="Downloads a separate copy just for this SKAZ profile. This can take several minutes."/>}
      {kind === 'signin' && <Row label="Where you sign in" hint={engine === 'codex' ?
        'Continue through Codex. When you ask, Codex sends your questions and relevant material text to OpenAI.' :
        'Continue in the agent’s sign-in prompt. Your chosen provider receives questions and relevant material text when you ask.'}/>}
      {install.progress && !signing ? <div className="set-row a50__install" role="status" aria-live="polite">
        <AnimalLoader size="inline"/><div className="set-row__l"><b>{install.progress}</b>
          {install.running && <small>This can take several minutes. You can close this panel and keep using SKAZ.</small>}</div>
      </div> : install.restart ? <Row label="Restart SKAZ" hint={'Quit and reopen SKAZ so it can find '+name+'.'}/> :
        kind === 'manage' ? <Row label={name}><State tone={status?.health === 'ready' ? 'ok':undefined}>{statusLabel(status)}</State></Row>
        : !offerCopy && !checkAgain && <Row label="Chats" hint="Other agents keep working meanwhile."/>}
      {!!steps.length && showAction && <div className="set-row a50__run">
        <ol className="a50__steps">{steps.map((s,n) => <li key={s} data-s={signing && n===0 ? 'done' : signing && n===1 ? 'now':''}><i aria-hidden="true"/><span>{s}</span></li>)}</ol>
      </div>}
    </div>
    {needsSetup && install.error && <p role="alert" className="s51-sub">{install.error}</p>}
    {success && <SignInResult {...success} agent={engine} close={()=>done(undefined)}/>}
    {key || signing ? engine==='codex' && !key ?
      <AccountSignIn agent={engine} provider="chatgpt" onClose={()=>setSigning(false)}
        onSuccess={()=>signedIn({id:'chatgpt',label:'ChatGPT'})}/> :
      <SetupAccount engine={engine} close={()=>{setSigning(false);addKey(false);}} signIn={signedIn}/> :
      <div className="a50__acts">
        {status?.health === 'unsupported_version' && <a className="btn ghost sm" href={updateInstructions[engine]}
          target="_blank" rel="noreferrer">Update instructions<Icon name="arrow-up-right"/></a>}
        {install.completed && <span className="a50__ok" role="status"><Icon name="circle-check"/>Installed</span>}
        {checkAgain ? <button type="button" className="btn line sm" disabled={busy}
          onClick={()=>run(install.check)}>Check installation</button> :
        showAction && <>
          {kind==='signin' && engine==='codex' && <button type="button" className="btn line sm" disabled={busy}
            onClick={()=>addKey(true)}>Add OpenAI API key</button>}
          <button type="button" className="btn fill sm" disabled={busy || statuses.loading || !status} onClick={()=>start()}>
            {busy && <AnimalLoader size="icon"/>}
            {primaryLabel}
          </button>
          {installed==='blocked' && offerCopy && <button type="button" className="btn line sm" disabled={busy || statuses.loading}
            onClick={()=>start('install')}>Install for SKAZ</button>}
        </>}
        {back && <button type="button" className="btn ghost sm" onClick={back}>{install.restart || install.completed || install.running ? 'Back to agents':'Not now'}</button>}
      </div>}
  </div>;
}

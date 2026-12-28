import { useCallback, useEffect, useRef, useState } from 'react';
import type { BbProviderId, BbProviderInstallStage, BbProviderInstallState } from '../types';
import { useProgress } from './controls';
import { requestProvider } from './providers';

const labels:Record<BbProviderInstallStage,string> = {
  prepare:'Preparing the installation',
  tools:'Checking developer tools',
  download:'Downloading the installer',
  repository:'Downloading the agent repository',
  venv:'Creating a Python environment',
  'python-deps':'Installing Python dependencies',
  verify:'Verifying the installation',
  acp:'Checking the ACP connection',
  publish:'Saving the agent for this profile',
  detect:'Checking that SKAZ can find the agent',
};

type Action = 'install'|'update';
type Installation = BbProviderInstallState | {status:'starting'|'stopped'|'unknown'};

function failure(state?:Installation) {
  if (state?.status === 'unknown') {return 'SKAZ couldn’t check the installation. Check again before starting another copy.';}
  if (state?.status === 'stopped') {return 'SKAZ couldn’t confirm that installation finished. Check the agent and try again.';}
  if (state?.status !== 'failed') {return;}
  if (state.timeoutSeconds === 30) {return 'The installer download timed out after 30 seconds. Check your connection and try again.';}
  const reason = state.timeoutSeconds === 600 ? 'Installation timed out after 10 minutes' : 'Installation failed';
  const step = state.stage && labels[state.stage];
  const hint = state.stage === 'tools' ? 'Check that the developer tools are installed.' :
    state.stage === 'download' || state.stage === 'repository' || state.stage === 'python-deps' ?
      'Check your connection and try again.' : 'Try again or use an installed copy if available.';
  return reason + (step ? ' while ' + step.charAt(0).toLowerCase()+step.slice(1) : '') + '. ' + hint;
}

/** Only the explicit start action can launch an installer. The first read after
 * reopening a panel and all later polls are read-only, including after errors. */
export function useAgentInstall(providerId:BbProviderId, inspect:boolean, refresh:()=>void) {
  const [state,setState] = useState<Installation>();
  const [kind,setKind] = useState<Action>('install');
  const active = useRef(false);
  const pending = useRef(false);
  // A passive check can outlive setup when the sign-in screen becomes available.
  const panel = useRef({mounted:true,inspect});
  useEffect(()=>{
    panel.current={mounted:true,inspect};
    return ()=>{panel.current.mounted=false;};
  },[inspect]);
  const request = useCallback(async (action?:Action)=>{
    if (pending.current) {return;}
    pending.current=true;
    const relevant=()=>panel.current.mounted && (panel.current.inspect || active.current);
    try {
      const reply=await requestProvider(action ? {action:'install',providerId,kind:action} : {action:'installStatus',providerId});
      if (!relevant()) {return;}
      if (reply.action!=='installStatus' && reply.action!=='install') {throw new Error('Installation status unavailable.');}
      const next=reply.install;
      const wasRunning=active.current;
      active.current=next.status==='running';
      setState(next.status==='idle' && wasRunning ? {status:'stopped'} : next);
      if (!active.current && (wasRunning || next.status==='completed' || next.status==='restart_required')) {refresh();}
    } catch {
      if (relevant()) {setState({status:'unknown'});}
    } finally {
      pending.current=false;
    }
  },[providerId,refresh]);
  function start(action:Action) {
    if (pending.current) {return;}
    active.current=true;
    setKind(action);
    setState({status:'starting'});
    return request(action);
  }
  useEffect(()=>{
    if (!inspect || state) {return;}
    let current=true;
    queueMicrotask(()=>{if (current) {void request();}});
    return ()=>{current=false;};
  },[inspect,state,request]);
  useProgress(state?.status==='running',()=>{void request();});
  const checking=inspect && !state;
  const running=state?.status==='running' || state?.status==='starting';
  const progress=checking ? 'Checking installation…' : running ?
    ((state.status==='running' && state.stage && labels[state.stage]) || (kind==='update' ? 'Updating' : 'Installing'))+'…' : undefined;
  return {start,check:()=>request(),kind,running,progress,unknown:state?.status==='unknown',error:failure(state),
    completed:state?.status==='completed',restart:state?.status==='restart_required'};
}

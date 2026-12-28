import './accounts.css';
import { useEffect, useRef, useState } from 'react';
import { Dialog, Icon, toast } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { BbProviderSignInOutput, BbSignInAccount } from '../types';
import { agentLabels } from './accounts';
import type { Agent } from './accounts';
import { providerIdOf, requestProvider } from './providers';

type Props = {provider:string;agent:Agent;onSuccess:()=>void;onClose:()=>void};
const labels = {chatgpt:'ChatGPT',copilot:'GitHub Copilot',nous:'Nous'};
function isAccount(value:string):value is BbSignInAccount {return Object.hasOwn(labels,value);}
function open(url:string) {window.open(url,'_blank','noopener,noreferrer');}

// One attempt per dialog. Late IPC replies cannot complete or cancel a later attempt.
export function AccountSignIn({provider,agent,onSuccess,onClose}:Props) {
  const providerId=providerIdOf(agent);
  const [approved,approve]=useState(false);
  const [attempt,retry]=useState(0);
  const [view,show]=useState<BbProviderSignInOutput>({status:'starting'});
  const success=useRef(onSuccess);
  useEffect(()=>{success.current=onSuccess;},[onSuccess]);
  useEffect(()=>{
    if (!approved) {return;}
    let disposed=false;
    let sessionId:string|undefined;
    let timer:number|undefined;
    let opened=false;
    function cancel() {
      if (sessionId) {
        void requestProvider({action:'cancelSignIn',providerId,sessionId}).catch(()=>undefined);
        sessionId=undefined;
      }
    }
    function fail() {
      cancel();
      if (!disposed) {show({status:'failed'});}
    }
    async function read() {
      if (!sessionId || disposed) {return;}
      const reply=await requestProvider({action:'signInOutput',providerId,sessionId});
      if (disposed) {return;}
      if (reply.action!=='signInOutput') {fail();return;}
      const next=reply.signIn;
      if (next.status==='finished') {
        sessionId=undefined;
        show(next);
        success.current();
        return;
      }
      if (next.status==='running' && !opened) {
        opened=true;
        open(next.url);
      }
      show(next);
      if (next.status==='running' || next.status==='starting' || next.status==='terminal') {
        timer=window.setTimeout(()=>void read().catch(fail),750);
      } else {sessionId=undefined;}
    }
    async function start() {
      if (disposed) {return;}
      if (!isAccount(provider)) {fail();return;}
      const action=attempt ? 'openSignInTerminal' : 'startSignIn';
      const reply=await requestProvider({action,providerId,account:provider,consent:true});
      if (reply.action!==action) {fail();return;}
      sessionId=reply.sessionId;
      if (disposed) {cancel();return;}
      await read();
    }
    void Promise.resolve().then(start).catch(fail);
    return ()=>{disposed=true;window.clearTimeout(timer);cancel();};
  },[agent,approved,attempt,provider,providerId]);
  const title='Sign in to '+(isAccount(provider) ? labels[provider] : 'account')+' for '+agentLabels[agent];
  const failed=view.status==='expired' || view.status==='failed' || view.status==='disconnected';
  if (!approved) {
    const destination=provider==='chatgpt' ? 'OpenAI' : provider==='copilot' ? 'GitHub Copilot' : 'Nous';
    return <Dialog title={title} hideTitle onClose={onClose}>
      <b>{title}</b>
      <p className="p54-note">When you use this connection, {agentLabels[agent]} sends your questions and relevant material text to {destination}. Signing in alone sends no materials.</p>
      <div className="p54-actions">
        <button type="button" className="btn fill" onClick={()=>approve(true)}>Continue to sign in</button>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
      </div>
    </Dialog>;
  }
  return <Dialog title={title} hideTitle onClose={onClose}>
    <b style={{fontSize:15.5}}>{title}</b>
    {view.status==='running' ? <>
      <p style={{marginTop:6,color:'var(--kb-muted-strong)',fontSize:14}}>Enter this code on the page that opened.</p>
      <div className="p54-code"><output>{view.code}</output>
        <button type="button" className="ib sm" aria-label="Copy code" data-tip="Copy code" onClick={()=>{
          void window.skazPaper.copyText(view.code).then(()=>toast('Copied')).catch(()=>toast('Couldn’t copy the code.','error'));
        }}><Icon name="copy"/></button>
      </div>
      <p style={{color:'var(--kb-muted)',fontSize:13}}>Waiting for you in the browser.{provider==='chatgpt' && ' The code lasts 15 minutes.'}</p>
    </> : failed ? <p role="alert" className="err">{view.status==='expired' ? 'This sign-in expired.' :
      attempt ? 'Couldn’t confirm the sign-in. Try again in Terminal.' : 'Couldn’t get a sign-in code from '+agentLabels[agent]+'.'}</p>
      : <p role="status">{view.status==='terminal' ? 'Finish signing in in Terminal.' :
        <><AnimalLoader size="inline"/> {view.status==='finished' ? 'Saving…' : 'Starting sign-in…'}</>}</p>}
    <div style={{display:'flex',gap:8,marginTop:16}}>
      {view.status==='running' && <button type="button" className="btn" onClick={()=>open(view.url)}>Open the page again</button>}
      {failed && isAccount(provider) && <button type="button" className="btn" onClick={()=>{
        show({status:'starting'});retry(value=>value+1);
      }}>Open in Terminal</button>}
      <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
    </div>
  </Dialog>;
}

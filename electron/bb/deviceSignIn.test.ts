import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { isBbProviderRequest } from '../../frontend/src/api/bbProviders';
import { commandFor, createSignIns, devicePrompt, signedIn } from './deviceSignIn';
import type { SignInTask } from './deviceSignIn';

const code = randomUUID().slice(0,8).toUpperCase().replace(/^(.{4})/u,'$1-');
const address = 'https://auth.openai.com/codex/device';
const secret = randomUUID();

it('pins commands and rejects terminal input, arbitrary providers, and forged links', () => {
  expect(commandFor('codex','chatgpt')).toEqual(['codex','login','--device-auth']);
  expect(commandFor('acp-hermes-agent','nous')).toEqual(['hermes','auth','add','nous','--type','oauth']);
  expect(commandFor('acp-opencode','copilot')).toEqual(['opencode','auth','login','github-copilot','--standalone']);
  expect(isBbProviderRequest({action:'signInInput',providerId:'codex',input:secret})).toBe(false);
  for (const account of ['copilot','nous','other','--version']) {
    expect(isBbProviderRequest({action:'startSignIn',providerId:'codex',account,consent:true})).toBe(false);
  }
  for (const url of [address+'.other',address+'?token='+secret,'https://example.org/'+address,
    'https://github.com/login/device','http://auth.openai.com/codex/device']) {
    expect(!!devicePrompt('chatgpt',url+'\n'+code+'\n')).toBe(false);
  }
  expect(!!devicePrompt('chatgpt',address+'\nPassword: '+code+'\n')).toBe(false);
});

it('retains only a verified challenge, expires failed attempts and never sends output to the renderer', async () => {
  let task!:SignInTask;
  const start = vi.fn((input:SignInTask) => {task=input;});
  const signIns=createSignIns(start);
  const id=signIns.start('codex','chatgpt',false);
  task.receive(secret+'\n\u001b[1mhttps://auth.open');
  expect(signIns.read('codex',id)).toEqual({status:'starting'});
  task.receive('ai.com/codex/device\u001b[0m\n'+code+'\n'+secret);
  const result = signIns.read('codex',id);
  expect(result.status==='running' && result.code===code && result.url===address).toBe(true);
  expect(JSON.stringify(result).includes(secret)).toBe(false);
  task.finish(true);
  expect(signIns.read('codex',id)).toEqual({status:'finished'});
  expect(signIns.read('codex',id)).toEqual({status:'disconnected'});
  const next=signIns.start('codex','chatgpt',false);
  task.receive('Unrecognized '+secret);
  task.finish(true);
  expect(signIns.read('codex',next)).toEqual({status:'failed'});
  expect(start).toHaveBeenCalledTimes(2);
  signIns.close();
});

it('cancels only the owning flow and opens a terminal only on an explicit request', () => {
  vi.useFakeTimers();
  const tasks: Array<SignInTask>=[];
  const signIns=createSignIns(task=>{ tasks.push(task); });
  try {
    const first=signIns.start('codex','chatgpt',false);
    vi.advanceTimersByTime(31_000);
    expect(tasks[0]?.signal.aborted).toBe(true);
    expect(signIns.read('codex',first)).toEqual({status:'failed'});
    const second=signIns.start('codex','chatgpt',true);
    signIns.cancel('codex',first);
    expect(tasks[1]?.manual).toBe(true);
    expect(tasks[1]?.signal.aborted).toBe(false);
    expect(signIns.read('codex',second)).toEqual({status:'terminal'});
    signIns.cancel('codex',second);
    expect(tasks[1]?.signal.aborted).toBe(true);
  } finally {signIns.close(); vi.useRealTimers();}
});

it('requires account metadata for the chosen provider before reporting a terminal sign-in',()=>{
  const list=JSON.stringify([{id:'github-copilot',connections:[{type:'credential'}]}]);
  expect(signedIn('acp-opencode','copilot',list)).toBe(true);
  expect(signedIn('acp-opencode','chatgpt',list)).toBe(false);
  expect(signedIn('acp-hermes-agent','nous','nous (1 credential):\n  #1  test   oauth id=test priority=1')).toBe(true);
  expect(signedIn('acp-hermes-agent','nous','nous (1 credential):\n  #1  test   api_key id=test priority=1')).toBe(false);
  expect(signedIn('codex','chatgpt','Logged in using ChatGPT')).toBe(true);
  expect(signedIn('codex','chatgpt','Not logged in')).toBe(false);
});

it('never confirms ambiguous or incomplete CLI sign-in output', () => {
  expect(signedIn('codex','chatgpt','Logged in using ChatGPT\nNot logged in')).toBe(false);
  expect(signedIn('codex','chatgpt','\n  Logged in using ChatGPT  \n')).toBe(true);
  const oauth = {type:'credential',method:'oauth'};
  for (const connections of [[oauth,oauth],[oauth,null],[oauth,{type:'credential',method:'unknown'}]]) {
    expect(signedIn('acp-opencode','chatgpt',JSON.stringify([{id:'openai',connections}]))).toBe(false);
  }
  expect(signedIn('acp-opencode','chatgpt',JSON.stringify([{id:'openai',connections:[
    {type:'credential',method:'api'},oauth,
  ]}]))).toBe(true);
  const one = 'nous (1 credential):\n  #1  test   oauth id=one priority=1';
  for (const output of [one+'\n'+one,one.replace('1 credential','2 credentials'),
    one.replace('1 credential','2 credentials')+'\n  #2  test   oauth id=two priority=2',one+' auth failed']) {
    expect(signedIn('acp-hermes-agent','nous',output)).toBe(false);
  }
});

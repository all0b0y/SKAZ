import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BbProviderInstallStage, BbProviderInstallState, BbProviderRequest, BbProviderResult, BbProviderStatus } from '../types';
import { AgentSetup } from './AgentSetup';

const bus = vi.hoisted(() => ({
  request:vi.fn<(request:BbProviderRequest)=>Promise<BbProviderResult>>(),
  invalidate:vi.fn(), add:vi.fn(),
}));
const missing:BbProviderStatus = {
  id:'acp-hermes-agent',health:'not_installed',enabled:true,version:null,
  canInstall:true,canUpdate:false,canSignIn:false,
};
let status:BbProviderStatus;
vi.mock('../core',()=>({
  api:{bbProvider:bus.request},invalidate:bus.invalidate,
  useData:()=>({data:[status],loading:false,reload:vi.fn()}),
  Brand:()=>null, Icon:()=>null, Dialog:()=>null, go:vi.fn(), report:vi.fn(), toast:vi.fn(),
}));
vi.mock('./accounts',()=>({addAccount:bus.add,useAccounts:vi.fn()}));
vi.mock('./AccountForm',()=>({AccountForm:()=>null,PickProvider:()=>null}));
vi.mock('./DeviceSignIn',()=>({
  AccountSignIn:({onSuccess}:{onSuccess:()=>void})=><button type="button" onClick={onSuccess}>Finish sign-in</button>,
}));
vi.mock('./AccountSelection',()=>({SignInResult:()=> <div>Account confirmed</div>}));

const reply = (install:BbProviderInstallState,action:'install'|'installStatus'='installStatus'):BbProviderResult=>({ok:true,action,install});
const idle = reply({status:'idle'});
const running = (stage?:BbProviderInstallStage)=>reply({status:'running',stage});
const button = (name:string) => screen.getByRole<HTMLButtonElement>('button',{name});
const click = async (name:string) => act(async()=>{fireEvent.click(button(name));});
const tick = async () => act(async()=>{await vi.advanceTimersByTimeAsync(1500);});
async function open() {
  const view=render(<AgentSetup engine="hermes"/>);
  await act(async()=>{});
  return view;
}

beforeEach(()=>{
  vi.useFakeTimers();
  status=missing;
  bus.request.mockResolvedValue(idle);
});
afterEach(()=>{cleanup();vi.useRealTimers();vi.resetAllMocks();});

it('offers the installed program first and explains the separate profile copy before either action',async()=>{
  status={...missing,installedCli:'blocked',enabled:false};
  bus.request.mockResolvedValueOnce(idle).mockResolvedValueOnce(reply({status:'running',stage:'prepare'},'install'));
  await open();
  expect(screen.getAllByRole('button')[0]).toBe(button('Use installed Hermes Agent'));
  expect(screen.getByText(/separate copy.*profile.*minutes/i)).toBeTruthy();
  expect(bus.request.mock.calls).toEqual([[{action:'installStatus',providerId:missing.id}]]);
  await click('Install for SKAZ');
  expect(bus.request).toHaveBeenLastCalledWith({action:'install',kind:'install',providerId:missing.id});
  expect(screen.queryByRole('button',{name:/install/i})).toBeNull();
  expect(screen.getByRole('status').textContent).toMatch(/prepar/i);
});

it('restores each reported stage without making up a percentage or restarting the job',async()=>{
  const stages:Array<[BbProviderInstallStage,RegExp]>=[
    ['prepare',/prepar/i],['tools',/tools/i],['download',/download/i],['repository',/repository/i],
    ['venv',/Python environment/i],['python-deps',/Python dependencies/i],['verify',/verif/i],
    ['acp',/ACP/],['publish',/sav/i],['detect',/find/i],
  ];
  for (const [stage] of stages) {bus.request.mockResolvedValueOnce(running(stage));}
  bus.request.mockResolvedValueOnce(reply({status:'completed'}));
  await open();
  for (const [,label] of stages) {
    expect(screen.getByRole('status').textContent).toMatch(label);
    expect(document.querySelector('[aria-valuenow]')).toBeNull();
    expect(document.body.textContent).not.toContain('%');
    expect(screen.queryByRole('button',{name:/install/i})).toBeNull();
    await tick();
  }
  expect(screen.getByText('Installed')).toBeTruthy();
  expect(bus.invalidate).toHaveBeenCalledWith('agents:statuses');
  await tick();
  expect(bus.request).toHaveBeenCalledTimes(stages.length+1);
  expect(bus.request.mock.calls.every(([request])=>request.action==='installStatus')).toBe(true);
});

it.each(['codex','opencode'] as const)('recovers a running %s installation without stage metadata after reopening',async engine=>{
  status={...missing,id:engine==='codex'?'codex':'acp-opencode'};
  bus.request.mockResolvedValue(running());
  const before=render(<AgentSetup engine={engine}/>);
  await act(async()=>{});
  before.unmount();
  await tick();
  render(<AgentSetup engine={engine}/>);
  await act(async()=>{});
  expect(screen.getByRole('status').textContent).toMatch(/installing/i);
  expect(screen.queryByRole('button',{name:/install/i})).toBeNull();
  expect(bus.request.mock.calls).toEqual(Array.from({length:2},()=>[{action:'installStatus',providerId:status.id}]));
});

it('does not turn idle into success after an installation disappears',async()=>{
  bus.request.mockResolvedValueOnce(running('venv')).mockResolvedValueOnce(idle);
  await open();
  await tick();
  expect(screen.queryByText('Installed')).toBeNull();
  expect(screen.getByRole('alert').textContent).toMatch(/couldn’t confirm/i);
  expect(button('Install for SKAZ').disabled).toBe(false);
  await tick();
  expect(bus.request).toHaveBeenCalledTimes(2);
});

it('does not overlap slow reads or keep polling while the panel is hidden',async()=>{
  let finish!:(reply:BbProviderResult)=>void;
  bus.request.mockResolvedValueOnce(running('download')).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  await open();
  await tick();
  await tick();
  expect(bus.request).toHaveBeenCalledTimes(2);
  await act(async()=>{finish(running('repository'));});
  try {
    document.documentElement.dataset.hidden='true';
    document.dispatchEvent(new Event('paper-visibility'));
    await tick();
    expect(bus.request).toHaveBeenCalledTimes(2);
  } finally {
    delete document.documentElement.dataset.hidden;
    document.dispatchEvent(new Event('paper-visibility'));
  }
  bus.request.mockResolvedValueOnce(reply({status:'completed'}));
  await tick();
  expect(screen.getByText('Installed')).toBeTruthy();
});

it('shows a single restart instruction after SKAZ detects a pending restart',async()=>{
  status={...missing,canInstall:false,health:'needs_restart'};
  bus.request.mockResolvedValueOnce(reply({status:'restart_required'}));
  await open();
  expect(screen.getByText('Restart SKAZ')).toBeTruthy();
  expect(screen.queryByText('Installed')).toBeNull();
  expect(screen.queryByRole('button',{name:/install/i})).toBeNull();
  await tick();
  expect(bus.request).toHaveBeenCalledOnce();
});

it.each([
  [{status:'failed',stage:'tools'},/developer tools/i],
  [{status:'failed',stage:'download',timeoutSeconds:30},/30 seconds/],
  [{status:'failed',stage:'python-deps',timeoutSeconds:600},/10 minutes/],
  [{status:'failed',stage:'python-deps'},/Python dependencies/],
] as const)('explains failure at $stage with limit $timeoutSeconds and permits an explicit retry',async(failed,label)=>{
  bus.request.mockResolvedValueOnce(running('prepare')).mockResolvedValueOnce(reply(failed))
    .mockResolvedValueOnce(reply({status:'restart_required'},'install'));
  await open();
  await tick();
  expect(screen.getByRole('alert').textContent).toMatch(label);
  expect(screen.queryByText('Installed')).toBeNull();
  await click('Install for SKAZ');
  expect(screen.getByText('Restart SKAZ')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button',{name:/install/i})).toBeNull();
  await tick();
  expect(bus.request).toHaveBeenCalledTimes(3);
});

it('checks the status again instead of starting another copy after a lost reply',async()=>{
  bus.request.mockResolvedValueOnce(running('prepare')).mockRejectedValueOnce(new Error('private diagnostic'))
    .mockResolvedValueOnce(running('repository'));
  await open();
  await tick();
  expect(screen.getByRole('alert').textContent).not.toContain('private diagnostic');
  await click('Check installation');
  expect(screen.getByRole('status').textContent).toMatch(/repository/i);
  expect(bus.request.mock.calls.every(([request])=>request.action==='installStatus')).toBe(true);
});

it('ignores an old probe after switching to a different agent and skips probing healthy agents',async()=>{
  let finish!:(reply:BbProviderResult)=>void;
  bus.request.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  const view=await open();
  status={...missing,id:'codex',health:'ready',canInstall:false};
  view.rerender(<AgentSetup engine="codex"/>);
  await act(async()=>{finish(running('venv'));});
  await tick();
  expect(screen.getByText('Ready')).toBeTruthy();
  expect(screen.queryByText(/Python environment/)).toBeNull();
  expect(bus.request).toHaveBeenCalledOnce();
});

it.each(['idle','running','completed','failed'] as const)('keeps the sign-in when a previous installation probe returns %s',async state=>{
  let finish!:(reply:BbProviderResult)=>void;
  status={...missing,id:'codex'};
  bus.request.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  bus.add.mockResolvedValue({});
  const view=render(<AgentSetup engine="codex"/>);
  await act(async()=>{});
  status={...status,health:'unauthenticated',canInstall:false,canSignIn:true};
  view.rerender(<AgentSetup engine="codex"/>);
  await click('Sign in with ChatGPT');
  await act(async()=>{finish(reply({status:state}));});
  await click('Finish sign-in');
  expect(screen.getByText('Account confirmed')).toBeTruthy();
  expect(screen.queryByText('Installed')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(bus.invalidate).not.toHaveBeenCalled();
  expect(bus.add).toHaveBeenCalledOnce();
});

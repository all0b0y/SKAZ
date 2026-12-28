import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { requestProvider } from './providers';
import { AccountSignIn } from './DeviceSignIn';

vi.mock('../core',()=>({ Icon:()=>null,toast:vi.fn(),Dialog:({children}:{children:ReactNode})=><div role="dialog">{children}</div> }));
vi.mock('./providers',()=>({ providerIdOf:()=> 'codex', requestProvider:vi.fn() }));
const sessionId=crypto.randomUUID();
const open=vi.fn();
const copyText=vi.fn(async (_text:string)=>undefined);

afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.resetAllMocks();});

function continueSignIn() {
  expect(screen.getByText(/questions and relevant material text to OpenAI/)).toBeTruthy();
  expect(requestProvider).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Continue to sign in'}));
}

it('can decline before starting a device or terminal session',async()=>{
  const close=vi.fn();
  render(<AccountSignIn agent="codex" provider="chatgpt" onSuccess={vi.fn()} onClose={close}/>);
  fireEvent.click(screen.getByText('Cancel'));
  await Promise.resolve();
  expect(close).toHaveBeenCalledOnce();
  expect(requestProvider).not.toHaveBeenCalled();
});

it('opens the device link once, copies only its code and waits for the agent to finish',async()=>{
  vi.stubGlobal('open',open);
  vi.stubGlobal('skazPaper',{copyText});
  const code=crypto.randomUUID().slice(0,8).toUpperCase().replace(/^(.{4})/u,'$1-');
  const url='https://auth.openai.com/codex/device';
  const success=vi.fn();
  vi.mocked(requestProvider).mockResolvedValueOnce({action:'startSignIn',ok:true,sessionId})
    .mockResolvedValueOnce({action:'signInOutput',ok:true,signIn:{status:'running',url,code}})
    .mockResolvedValue({action:'signInOutput',ok:true,signIn:{status:'finished'}});
  render(<AccountSignIn agent="codex" provider="chatgpt" onSuccess={success} onClose={vi.fn()}/>);
  continueSignIn();
  const copy=await screen.findByRole('button',{name:'Copy code'});
  expect(screen.getByText('Sign in to ChatGPT for Codex')).toBeTruthy();
  expect(open).toHaveBeenCalledExactlyOnceWith(url,'_blank','noopener,noreferrer');
  expect(success).not.toHaveBeenCalled();
  fireEvent.click(copy);
  expect(copyText.mock.calls.length===1 && copyText.mock.calls[0]?.[0]===code).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'Open the page again'}));
  expect(open).toHaveBeenCalledTimes(2);
  await waitFor(()=>expect(success).toHaveBeenCalledTimes(1),{timeout:2000});
});

it('requires a click for Terminal and cancels a pending attempt on close',async()=>{
  const success=vi.fn();
  const failure=crypto.randomUUID();
  const request=vi.mocked(requestProvider).mockRejectedValueOnce(new Error(failure))
    .mockResolvedValueOnce({action:'openSignInTerminal',ok:true,sessionId})
    .mockResolvedValue({action:'signInOutput',ok:true,signIn:{status:'terminal'}});
  const ui=render(<AccountSignIn agent="codex" provider="chatgpt" onSuccess={success} onClose={vi.fn()}/>);
  continueSignIn();
  const fallback=await screen.findByRole('button',{name:'Open in Terminal'});
  expect(screen.getByRole('alert').textContent?.includes(failure)).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(fallback);
  await screen.findByText('Finish signing in in Terminal.');
  ui.unmount();
  expect(request).toHaveBeenLastCalledWith({action:'cancelSignIn',providerId:'codex',sessionId});
  expect(success).not.toHaveBeenCalled();
});

it('closes a late session after unmount without polling it or registering an account',async()=>{
  const success=vi.fn();
  let resolveStart!:()=>void;
  const request=vi.mocked(requestProvider).mockImplementationOnce(()=>new Promise(resolve=>{
    resolveStart=()=>resolve({action:'startSignIn',ok:true,sessionId});
  })).mockResolvedValue({action:'cancelSignIn',ok:true});
  const ui=render(<AccountSignIn agent="codex" provider="chatgpt" onSuccess={success} onClose={vi.fn()}/>);
  continueSignIn();
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(1));
  ui.unmount();
  resolveStart();
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(2));
  expect(request).toHaveBeenLastCalledWith({action:'cancelSignIn',providerId:'codex',sessionId});
  expect(success).not.toHaveBeenCalled();
});

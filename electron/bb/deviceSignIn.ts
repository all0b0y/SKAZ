import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type { BbProviderId, BbProviderSignInOutput, BbSignInAccount } from '../../frontend/src/api/bbProviders';

const destinations = {
  chatgpt: ['https://auth.openai.com/codex/device'],
  copilot: ['https://github.com/login/device'],
  nous: ['https://portal.nousresearch.com/device', 'https://portal.nousresearch.com/activate'],
};

function target(account: BbSignInAccount) {
  return account === 'copilot' ? 'github-copilot' : 'openai';
}

export function commandFor(id: BbProviderId, account: BbSignInAccount): [string, ...Array<string>] {
  if (id === 'codex') {return ['codex', 'login', '--device-auth'];}
  if (id === 'acp-hermes-agent') {
    return ['hermes', 'auth', 'add', account === 'nous' ? 'nous' : 'openai-codex', '--type', 'oauth'];
  }
  return ['opencode', 'auth', 'login', target(account), '--standalone'];
}

// Never promote an arbitrary CLI link or other terminal text to the renderer.
export function devicePrompt(account: BbSignInAccount, raw: string) {
  const text = stripVTControlCharacters(raw);
  const fields = text.split(/\s+/u);
  const url = destinations[account].find(value => fields.includes(value));
  const code = /^(?:[ \t│┃]*)(?:(?:Your |Device |User )?[Cc]ode:[ \t]*)?([A-Z0-9]{4}-[A-Z0-9]{4})[ \t]*$/mu.exec(text)?.[1];
  return url && code ? {url, code} : undefined;
}

function browserLogin(account: BbSignInAccount, method: unknown) {
  return method === 'oauth' || method === 'chatgpt' || method === 'browser' || method === 'device'
    || (account === 'copilot' && (method === undefined || method === null || method === ''));
}

export function signedIn(id: BbProviderId, account: BbSignInAccount, raw: string) {
  const text = stripVTControlCharacters(raw);
  if (id === 'codex') {return account==='chatgpt' && text.trim().toLowerCase()==='logged in using chatgpt';}
  if (id === 'acp-hermes-agent') {
    const expected = account === 'nous' ? 'nous' : 'openai-codex';
    let match = false;
    let expectedCount: number | undefined;
    let seen = 0;
    let logins = 0;
    for (const line of text.split(/\r?\n/u)) {
      if (/^\S/u.test(line)) {
        const header = /^(\S+) \((\d+) credentials?\):\s*$/u.exec(line);
        match = header?.[1] === expected;
        if (match) {
          if (expectedCount !== undefined) {return false;}
          expectedCount = Number(header?.[2]);
        }
      }
      if (!match || !line.startsWith('  #')) {continue;}
      const row = /^ {2}#\d+ {2}.*? +([a-z_]+) +id=\S+ priority=-?\d+/u.exec(line);
      if (!row) {return false;}
      seen++;
      if (row[1] === 'oauth') {
        if (line.includes('auth failed')) {return false;}
        logins++;
      }
    }
    return seen === expectedCount && logins === 1;
  }
  try {
    const rows: unknown = JSON.parse(text);
    if (!Array.isArray(rows)) {return false;}
    let logins = 0;
    for (const row of rows as Array<unknown>) {
      if (!row || typeof row !== 'object' || !('id' in row) || typeof row.id !== 'string') {return false;}
      if (row.id !== target(account)) {continue;}
      if (!('connections' in row) || !Array.isArray(row.connections)) {return false;}
      for (const item of row.connections as Array<unknown>) {
        if (!item || typeof item !== 'object' || !('type' in item) || typeof item.type !== 'string') {return false;}
        if (item.type !== 'credential') {continue;}
        const method = 'method' in item ? item.method : undefined;
        if (browserLogin(account, method)) {logins++;}
        else if (method !== 'key' && method !== 'api_key' && method !== 'api') {return false;}
      }
    }
    return logins === 1;
  } catch {return false;}
}

export type SignInTask = {
  id: BbProviderId;
  account: BbSignInAccount;
  signal: AbortSignal;
  manual: boolean;
  receive: (chunk:string) => void;
  finish: (verified:boolean) => void;
};
type Attempt = {sessionId:string; state:BbProviderSignInOutput; stop:()=>void};

export function createSignIns(launch:(task:SignInTask)=>void) {
  const active = new Map<BbProviderId,Attempt>();
  function cancel(id:BbProviderId, sessionId:string) {
    const entry = active.get(id);
    if (entry && entry.sessionId === sessionId) {active.delete(id); entry.stop();}
  }
  function start(id:BbProviderId, account:BbSignInAccount, manual:boolean) {
    active.get(id)?.stop();
    const controller = new AbortController();
    const {signal} = controller;
    const sessionId = randomUUID();
    let buffer = '';
    let timer: ReturnType<typeof setTimeout>;
    const entry:Attempt = {
      sessionId, state: {status:manual ? 'terminal' : 'starting'},
      stop: () => {clearTimeout(timer); buffer=''; controller.abort();},
    };
    active.set(id,entry);
    function end(status:'finished'|'expired'|'failed') {
      if (signal.aborted) {return;}
      entry.state={status};
      entry.stop();
      timer=setTimeout(()=>cancel(id,sessionId),60_000);
    }
    const expire = () => end('expired');
    timer = manual ? setTimeout(expire,900_000) : setTimeout(()=>end('failed'),30_000);
    function receive(chunk:string) {
      if (signal.aborted || entry.state.status !== 'starting') {return;}
      buffer = (buffer + chunk).slice(-8192);
      const prompt = devicePrompt(account, buffer);
      if (!prompt) {return;}
      buffer = '';
      entry.state = {status:'running', ...prompt};
      clearTimeout(timer);
      timer = setTimeout(expire,900_000);
    }
    try {
      launch({id,account,signal,manual,receive,
        finish: verified => end(verified && (manual || entry.state.status === 'running') ? 'finished' : 'failed')});
    } catch {end('failed');}
    return sessionId;
  }
  function read(id:BbProviderId, sessionId:string):BbProviderSignInOutput {
    const entry=active.get(id);
    if (!entry || entry.sessionId !== sessionId) {return {status:'disconnected'};}
    if (['finished','expired','failed'].includes(entry.state.status)) {cancel(id,sessionId);}
    return entry.state;
  }
  const busy = (id?: BbProviderId) => [...active].some(([provider,entry]) =>
    (!id || id===provider) && ['starting','running','terminal'].includes(entry.state.status));
  return {start, read, cancel, busy, close:()=>{for (const [id,entry] of active) {cancel(id,entry.sessionId);}}};
}

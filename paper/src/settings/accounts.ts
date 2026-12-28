import { api, get, invalidate, publishData, send, toast, useData } from '../core';

export const agents = ['codex', 'hermes', 'opencode'] as const;
export type Agent = typeof agents[number];
export const agentLabels = {codex:'Codex',hermes:'Hermes',opencode:'OpenCode'};
export type Provider = {id:string;label:string;kind:'key'|'signin'|'local';agents:Array<Agent>};
export type Account = {
  id:string; provider:string; label:string; kind:Provider['kind']; base_url:string|null;
  key_last4:string|null; state:'ok'|'refused'|'unchecked'; checked_at:string|null; external_agent:Agent|null;
  agent_states?:Partial<Record<Agent,'ok'|'refused'>>;
};
export function accountState(account:Account, agent:Agent) {
  const states = account.agent_states;
  const state = states && typeof states === 'object' && !Array.isArray(states) ? states[agent] : undefined;
  return state === 'ok' || state === 'refused' ? state : account.state;
}
export type AccountList = {
  accounts:Array<Account>;providers:Array<Provider>;agents:Record<Agent,Array<string>>;
  // What an agent could not do with the saved keys. Empty when every agent uses them.
  problems?:Partial<Record<Agent,string>>;
};
type Edit = {label?:string;key?:string;base_url?:string};
type Create = Edit & {provider:string;kind:Provider['kind'];agents:Array<Agent>};

export function useAccounts(enabled=true) {
  return useData(enabled ? 'settings:accounts' : null,()=>get<AccountList>('/kb/accounts'));
}

async function changed(result:Promise<AccountList>) {
  const list = await result;
  // The desktop service remembers model lists for some minutes. A new key must show at once.
  try {await api.bbProvider?.({action:'forget'});} catch {/* the web build has no desktop service */}
  publishData('settings:accounts',list);
  invalidate('agents:statuses');
  invalidate('agents:models:');
  return list;
}

const path = (id:string) => '/kb/accounts/' + encodeURIComponent(id);
export const addAccount = (data:Create) => changed(send<AccountList>('POST','/kb/accounts',data));
export const editAccount = (id:string,data:Edit) => changed(send<AccountList>('PATCH',path(id),data));
export async function checkAccount(id:string) {
  const data=await changed(send<AccountList>('POST',path(id) + '/check'));
  const account=data.accounts.find(a=>a.id===id);
  if (account?.kind==='signin') {
    const retry=signInAgain(data,account);
    if (retry) {toast(retry, 'info'); return;}
  }
  if (account?.state==='unchecked') {
    toast(account.kind==='signin' ? 'Could not verify this sign-in. Sign in again to confirm it.' :
      'Could not check this account. Try again.', 'info');
  } else if (account?.state==='ok') {toast(account.label+' works.', 'ok');}
}
export const removeAccount = (id:string) => changed(send<AccountList>('DELETE',path(id)));
export function toggleAccount(list:AccountList, agent:Agent, id:string) {
  const current = list.agents[agent];
  const account_ids = current.includes(id) ? current.filter(value=>value !== id) : [...current,id];
  return changed(send<AccountList>('PUT','/kb/agents/' + agent + '/accounts',{account_ids}));
}

export function usedBy(data:AccountList, id:string) {
  return agents.filter(agent=>data.agents[agent].includes(id));
}

export function assigned(data:AccountList, agent:Agent) {
  return data.agents[agent].flatMap(id=>data.accounts.filter(a=>a.id===id && accountState(a,agent)!=='refused'));
}

export function signInAgain(data:AccountList, account:Account) {
  if (account.kind!=='signin') {return '';}
  const refused=usedBy(data,account.id).filter(agent=>accountState(account,agent)==='refused');
  return refused.length ? refused.map(agent=>agentLabels[agent]).join(', ')+' · Sign in again.' : '';
}

export function impact(data:AccountList, account:Account) {
  const used = usedBy(data,account.id);
  const names = new Intl.ListFormat('en').format(used.map(a=>agentLabels[a]));
  const first = account.kind==='key' ? 'The key is deleted here' + (names ? ' and in ' + names : '') + '.' :
    account.kind==='signin' ? 'This sign-in is removed from SKAZ.' : 'This address is removed from SKAZ.';
  const changes = used.map(agent=>{
    const active = assigned(data,agent);
    if (active[0]?.id!==account.id) {return '';}
    return agentLabels[agent] + (active[1] ? ' will switch to ' + active[1].label + '.' : ' will have no account.');
  });
  return [first,...changes].filter(Boolean).join(' ');
}

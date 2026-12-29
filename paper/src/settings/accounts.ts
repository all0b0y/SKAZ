import { api, get, invalidate, publishData, send, toast, useData } from '../core';

export const agents = ['codex', 'hermes', 'opencode'] as const;
export type Agent = typeof agents[number];
export const agentLabels = {codex:'Codex',hermes:'Hermes',opencode:'OpenCode'};
export type Provider = {id:string;label:string;kind:'key'|'signin'|'local';agents:Array<Agent>};
type Check = 'ok'|'refused'|'unchecked';
export type Account = {
  id:string; provider:string; label:string; kind:Provider['kind']; base_url:string|null;
  key_last4:string|null; state:Check; checked_at:string|null; external_agent:Agent|null;
  external_count?:number|null;
  agent_states?:Partial<Record<Agent,Check>>;
};
export function accountState(account:Account, agent:Agent) {
  const state=account.agent_states?.[agent];
  return state==='ok' || state==='refused' || state==='unchecked' ? state : account.state;
}
type AgentRoutes = Partial<Record<Agent,Record<string,string>>>;
export type AccountList = {
  accounts:Array<Account>;providers:Array<Provider>;agents:Record<Agent,Array<string>>;
  problems?:Partial<Record<Agent,string>>;
  route_problems?:AgentRoutes;
  active?:AgentRoutes;
  applied?:AgentRoutes;
  revision?:string|null;
  direct?:Record<string,string>;
  direct_selected?:Record<string,string>;
  previous_shared?:Array<Agent>;
};
type Edit = {label?:string;key?:string;base_url?:string};
type Create = Edit & {provider:string;kind:Provider['kind'];agents:Array<Agent>;direct?:boolean};

export function useAccounts(enabled=true) {
  return useData(enabled ? 'settings:accounts' : null,()=>get<AccountList>('/kb/accounts'));
}

export async function refreshAccounts(list?:AccountList) {
  if (list) {publishData('settings:accounts',list);}
  else {invalidate('settings:accounts');}
  for (const key of ['settings:keys','settings:science','settings:speech','settings:privacy','settings:health','decisions']) {
    invalidate(key);
  }
  try {await api.bbProvider?.({action:'forget'});} catch {/* Web builds have no desktop service. */}
  invalidate('agents:statuses');
  invalidate('agents:models:');
}
async function changed(result:Promise<AccountList>) {
  // On partial failure a previous browser sign-in may need restoring by hand.
  const list = await result.catch(async (error:unknown)=>{
    await refreshAccounts();
    throw error;
  });
  await refreshAccounts(list);
  return list;
}

const path = (id:string) => '/kb/accounts/' + encodeURIComponent(id);
export const addAccount = (data:Create) => changed(send<AccountList>('POST','/kb/accounts',data));
export const editAccount = (id:string,data:Edit) => changed(send<AccountList>('PATCH',path(id),data));
export async function checkAccount(id:string) {
  const data=await changed(send<AccountList>('POST',path(id) + '/check'));
  const account=data.accounts.find(a=>a.id===id);
  if (!account) {return;}
  if (account.kind==='signin') {
    const retry=signInAgain(data,account);
    if (retry) {toast(retry, 'info'); return;}
  }
  if (account.state==='unchecked') {
    toast(account.kind==='signin' ? 'Could not verify this sign-in. Sign in again to confirm it.' :
      'Could not check this account. Try again.', 'info');
  } else if (account.state==='ok' && !usedBy(data,id).some(agent=>routeProblem(data,agent,account.provider))) {
    toast(account.label+' works.', 'ok');
  }
}
export const removeAccount = (id:string) => changed(send<AccountList>('DELETE',path(id)));
export const selectDirect = (id:string) => changed(send<AccountList>('PUT',path(id)+'/direct'));
export const stopDirect = (id:string) => changed(send<AccountList>('DELETE',path(id)+'/direct'));
const agentPath = (agent:Agent) => '/kb/agents/' + agent + '/accounts';
export const signOut = (agent:Agent,id:string) =>
  changed(send<AccountList>('DELETE',agentPath(agent)+'/'+encodeURIComponent(id)));
export const detachSignIn = (agent:Agent,id:string) =>
  changed(send<AccountList>('DELETE',agentPath(agent)+'/'+encodeURIComponent(id)+'/assignment'));

export function accountRoute(agent:Agent,provider:string) {
  return agent!=='hermes' && provider==='chatgpt' ? 'openai' : provider;
}

export function routeProblem(data:AccountList,agent:Agent,provider:string) {
  const slot=accountRoute(agent,provider);
  const reported=data.route_problems?.[agent]?.[slot];
  if (reported) {return reported;}
  if (data.applied && data.active?.[agent]?.[slot]!==data.applied[agent]?.[slot]) {
    return 'The selected account has not been applied. Check the connection in Settings.';
  }
  // Older snapshots only reported failures per agent. Never let one route's
  // failure block a different provider when per-route information is available.
  return data.route_problems ? undefined : data.problems?.[agent];
}

function routeAccounts(data:AccountList,agent:Agent,provider:string) {
  const route=accountRoute(agent,provider);
  return data.agents[agent].flatMap(id=>data.accounts.filter(row=>row.id===id && !row.external_agent &&
    accountRoute(agent,row.provider)===route));
}

// Verification and selection are distinct. A failed first choice never promotes a paid backup.
export function activeAccount(data:AccountList,agent:Agent,provider:string) {
  const rows=routeAccounts(data,agent,provider);
  if (!data.active) {return rows.find(row=>row.kind==='signin' || accountState(row,agent)!=='refused');}
  const selected=data.active[agent]?.[accountRoute(agent,provider)];
  return rows.find(row=>row.id===selected);
}
export function mustSwitchFirst(data:AccountList,agent:Agent,account:Account) {
  return activeAccount(data,agent,account.provider)?.id===account.id &&
    routeAccounts(data,agent,account.provider).some(row=>row.id!==account.id &&
      (row.kind==='signin' || accountState(row,agent)!=='refused'));
}

function updateOrder(data:AccountList,agent:Agent,ids:Array<string>,retry?:string) {
  const account_ids=ids.filter(id=>data.accounts.some(row=>row.id===id && !row.external_agent));
  return changed(send<AccountList>('PUT',agentPath(agent),{account_ids,...(retry && {select_id:retry})}));
}
export function toggleAccount(list:AccountList, agent:Agent, id:string) {
  const current = list.agents[agent];
  return updateOrder(list,agent,current.includes(id) ? current.filter(value=>value !== id) : [...current,id]);
}
export function selectAccount(data:AccountList,agent:Agent,account:Account) {
  if (activeAccount(data,agent,account.provider)?.id===account.id && routeProblem(data,agent,account.provider)) {
    return updateOrder(data,agent,data.agents[agent],account.id);
  }
  // Reorder only slots of the selected provider, preserving every other position.
  const group=routeAccounts(data,agent,account.provider).map(row=>row.id);
  const ordered=[account.id,...group.filter(id=>id!==account.id)];
  const ids=data.agents[agent].map(id=>group.includes(id)?ordered.shift() ?? id:id);
  return updateOrder(data,agent,ids);
}

export function usedBy(data:AccountList, id:string) {
  return agents.filter(agent=>data.agents[agent].includes(id));
}
export function assigned(data:AccountList, agent:Agent) {
  return data.accounts.filter(a=>activeAccount(data,agent,a.provider)?.id===a.id);
}
export function signInAgain(data:AccountList, account:Account) {
  if (account.kind!=='signin') {return '';}
  return usedBy(data,account.id).flatMap(agent=>{
    const state=accountState(account,agent);
    return state==='ok' ? [] : [agentLabels[agent]+(state==='refused' ? ' · Sign in again.' : ' · Not verified')];
  }).join(' • ');
}

export function source(account:Account) {
  if (account.kind==='local') {return account.label+' · local';}
  if (account.kind==='signin') {return account.label+' · subscription';}
  return account.label+' · API key'+(account.key_last4?' ending in '+account.key_last4:'');
}
export const directUses=new Map([
  ['openrouter','wiki decisions'],['openai','OpenAI speech'],['soniox','Soniox speech'],['openalex','OpenAlex search'],
]);
export function isDirect(data:AccountList,account:Account) {
  return (data.direct_selected ?? data.direct)?.[account.provider]===account.id;
}

export function impact(data:AccountList, account:Account) {
  const names=new Intl.ListFormat('en').format(usedBy(data,account.id).map(agent=>agentLabels[agent]));
  if (account.kind==='signin') {
    return 'Removing this account also signs out in SKAZ’s folders of '+names+'. Your own '+names+
      (usedBy(data,account.id).length>1 ? ' stay' : ' stays')+' signed in. No other account will be selected automatically.';
  }
  const direct=isDirect(data,account) ? directUses.get(account.provider) : undefined;
  const first=account.kind==='key' ? 'This deletes the key from SKAZ' + (names ? ' and its copies in ' + names : '') + '.' :
    'This removes the address from SKAZ.';
  return [first, direct && 'SKAZ will stop using it for '+direct+'.',
    'No other account will be selected automatically.'].filter(Boolean).join(' ');
}

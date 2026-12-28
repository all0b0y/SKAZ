import { accountRouteForModel, agentForProvider, isFreeModel } from '../../frontend/src/api/bbAccountRoutes';
import type { BbProviderId } from '../../frontend/src/api/bbProviders';

export interface AccountRoute {
  revision: string | null;
  ready: boolean;
  problem: string | null;
}

/** Keep the model id, private endpoint and key labels out of the internal GET. */
export function accountRoutePath(provider: BbProviderId, model?: string | null, catalogRoute?: string | null) {
  const route = accountRouteForModel(provider, model, catalogRoute);
  const query = route && /^[A-Za-z0-9_.-]{1,80}$/u.test(route) ? '?provider='+route : '';
  const free = provider === 'acp-opencode' && isFreeModel(route,model) ? '&free=true' : '';
  return '/kb/accounts/route/'+agentForProvider[provider]+query+free;
}

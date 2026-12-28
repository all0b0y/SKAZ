import type { KbAgent } from '../../api/kb/types.gen';

/** Catalog display policy for an explicit provider; not a verdict about runtime routing support. */
export function providerEnabled(agent: KbAgent, provider: string): boolean {
  return agent.providers.find((section) => section.id === provider)?.visible !== false;
}

/** Leave unknown and agent-default routes to the backend rather than guessing their provider. */
export function disabledModelProvider(agent: KbAgent | undefined, model: string | null | undefined) {
  const provider = model ? agent?.models.find((option) => option.id === model)?.provider : undefined;
  return provider === undefined ? undefined : agent?.providers.find((section) => section.id === provider && !section.visible);
}

export function disabledModelReason(agent: KbAgent | undefined, model: string | null | undefined): string | null {
  const provider = disabledModelProvider(agent, model);
  return provider ? `${provider.label} is disabled. Choose another model, or enable the provider in Edit models.` : null;
}

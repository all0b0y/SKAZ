// @vitest-environment node
import { expect, it } from 'vitest';
import { accountRouteForModel } from '../../frontend/src/api/bbAccountRoutes';
import { accountRoutePath } from './accountRouting';

it('checks exactly the selected integration and never sends the model ID or custom endpoint',()=>{
  expect(accountRoutePath('codex','gpt')).toBe('/kb/accounts/route/codex?provider=openai');
  expect(accountRoutePath('acp-opencode','openai/model')).toBe('/kb/accounts/route/opencode?provider=openai');
  expect(accountRoutePath('acp-opencode','OpenAI/model')).toBe('/kb/accounts/route/opencode?provider=openai');
  expect(accountRoutePath('acp-opencode','github-copilot/model')).toBe('/kb/accounts/route/opencode?provider=copilot');
  expect(accountRoutePath('acp-opencode','ollama/local')).toBe('/kb/accounts/route/opencode?provider=ollama');
  expect(accountRoutePath('acp-hermes-agent','openai-codex:model')).toBe('/kb/accounts/route/hermes?provider=chatgpt');
  expect(accountRoutePath('acp-hermes-agent','openai-api:model')).toBe('/kb/accounts/route/hermes?provider=openai');
  expect(accountRoutePath('acp-hermes-agent','custom:private:model')).toBe('/kb/accounts/route/hermes');
  expect(accountRoutePath('acp-hermes-agent','unqualified','openai-api')).toBe('/kb/accounts/route/hermes?provider=openai');
  expect(accountRoutePath('acp-opencode','opencode/free')).toBe('/kb/accounts/route/opencode?provider=opencode-zen&free=true');
  expect(accountRoutePath('acp-opencode','opencode/paid')).toBe('/kb/accounts/route/opencode?provider=opencode-zen');
  expect(accountRoutePath('acp-opencode','openai/free')).toBe('/kb/accounts/route/opencode?provider=openai');
  expect(accountRoutePath('acp-opencode','x&other=route/model')).toBe('/kb/accounts/route/opencode');
});

it('resolves native route aliases without merging different custom endpoints',()=>{
  expect(accountRouteForModel('acp-hermes-agent','custom:one:model')).toBe('custom:one');
  expect(accountRouteForModel('acp-hermes-agent','custom:two:model')).toBe('custom:two');
  expect(accountRouteForModel('acp-opencode','google/model')).toBe('gemini');
  expect(accountRouteForModel('acp-opencode','opencode/model')).toBe('opencode-zen');
  expect(accountRouteForModel('acp-opencode','openai-codex/model')).toBe('openai');
  expect(accountRouteForModel('acp-opencode','unknown')).toBeUndefined();
});

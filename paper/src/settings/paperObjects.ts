// Paper r053. Static choices and onboarding copy from the supplied source.
// js/onboard50.js
export const STEPS = [['ask', 'Ask'], ['agent', 'Who answers'], ['sources', 'Your sources'], ['study', 'Listen & remember'], ['ready', 'Ready']] as const;
export const LANGS = [['ru', 'Русский', 'Russian'], ['en', 'English'], ['de', 'Deutsch', 'German'], ['es', 'Español', 'Spanish'], ['fr', 'Français', 'French'], ['uk', 'Українська', 'Ukrainian']] as const;
export const TITLE = {
  ask: ['Ask your library', 'Questions go to an agent that reads your papers, not the whole internet. Answers cite the page.'],
  agent: ['Choose who answers', 'SKAZ works with the agents you already use. Sign in to one; the rest can wait.'],
  sources: ['Bring your sources', 'Everything stays in one folder you own. Nothing is uploaded unless you say so.'],
  study: ['Listen and remember', 'Record lectures, then keep what matters with short daily cards.'],
  ready: ['You are set', 'Here is what SKAZ will use. You can change any of it in Settings.'],
} as const;
export const MSG = [['Compare ', ''], ['@Ebbinghaus 1885', 'tok'], [' and ', ''], ['@Murre 2015', 'tok'], [' on the first hour', '']] as const;

// js/settings.js
export const BASES = [['paper', 'Paper', '#f7f5f0', '#1c1b19'], ['milk', 'Milk', '#fbfaf6', '#181816'], ['sand', 'Sepia', '#f3ecdf', '#1d1a15'], ['slate', 'Slate', '#f4f5f6', '#1a1c1f'], ['white', 'White', '#ffffff', '#141414']] as const;
export const ACCENTS = [['cobalt', 'Cobalt', '#2340d8'], ['ink', 'Ink', 'light-dark(#0a0a0a, #f2f2f2)'], ['clay', 'Clay', '#a8401c'], ['petrol', 'Petrol', '#0a6872'], ['plum', 'Plum', '#76308a']] as const;
export const BUDGET = [30, 60, 120, 240] as const;
export const WIDE = new Set(['speech-languages', 'search-never', 'search-only', 'search-prefer', 'base', 'accent', 'humanizer', 'decisions']);

// js/settings51.js
export const AREA = { chat: 'Chat', practice: 'Practice', personal: 'Personal profile' } as const;
export const STATUS = { ready: 'In use', not_used: 'Not used', shadow: 'Learning · not used', conflict: 'Conflicting instructions' } as const;
export const AROW = { codex: 'agent-codex', claude_code: 'agent-claude', hermes: 'agent-hermes', opencode: 'agent-opencode' } as const;
// js/agents50.js, without its illustrative account and version values.
export const AGENT_STEPS = {
    update: (a: {name:string}, i: {next:string}) => [`Download ${i.next}`, 'Install', `Restart ${a.name}`, 'Ready'],
    install: () => ['Download', 'Install', 'Check it runs', 'Ready'],
    signin: (i: {site?:string}) => [`Open ${i.site || 'the sign-in page'}`, 'Waiting for you to sign in there', 'Ready'],
  };

// js/settings51.js. Keep the provider labels, icon keys and the original connection list.
// Availability, authentication, installed models and selection are always read from BB.
export const AVAIL = [['xai', 'xAI', 'xai'], ['google', 'Google AI Studio', 'gemini-color'], ['vertex', 'Vertex AI', 'vertexai-color'], ['bedrock', 'Amazon Bedrock', 'bedrock-color'], ['azure', 'Azure AI Foundry', 'azureai-color'],
    ['deepinfra', 'DeepInfra', 'deepinfra-color'], ['novita', 'Novita', 'novita-color'], ['nebius', 'Nebius', 'nebius'], ['vercel', 'Vercel AI Gateway', 'vercel'], ['minimax', 'MiniMax', 'minimax-color'],
    ['alibaba', 'Alibaba Cloud', 'alibabacloud-color'], ['stepfun', 'StepFun', 'stepfun-color'], ['mimo', 'Xiaomi MiMo', 'xiaomimimo'], ['upstage', 'Upstage', 'upstage-color'], ['arcee', 'Arcee', 'arcee-color'],
    ['kilo', 'Kilo Code', 'kilocode'], ['hunyuan', 'Tencent Hunyuan', 'hunyuan-color']] as const;
export const PROVIDER_LABELS = [
  ['openai', 'OpenAI', 'openai'],
  ['anthropic', 'Anthropic', 'anthropic'],
  ['nous', 'Nous Portal', 'nousresearch'],
  ['openrouter', 'OpenRouter', 'openrouter'],
  ['copilot', 'GitHub Copilot', 'githubcopilot'],
  ['zen', 'OpenCode Zen', 'opencode'],
  ['zai', 'Z.ai', 'zai'],
  ['deepseek', 'DeepSeek', 'deepseek-color'],
  ['moonshot', 'Moonshot AI', 'kimi-color'],
  ['hf', 'Hugging Face', 'huggingface-color'],
  ['nvidia', 'NVIDIA NIM', 'nvidia-color'],
  ['fireworks', 'Fireworks', 'fireworks-color'],
  ['ollama', 'Ollama', 'ollama'],
  ['lmstudio', 'LM Studio', 'lmstudio'],
  ...AVAIL,
] as const;

// js/settings.js privacyTable(rows)
export const PRIVACY = { 'p-soniox': ['Audio of your recordings', 'While recording, if Soniox is on', '—'], 'p-agent': ['Your messages and the passages they cite', 'When you ask', 'Per the agent’s terms'],
      'p-openrouter': ['Wiki text, if a wiki job uses it', 'During wiki jobs', 'Per the provider'], 'p-local': ['Everything else: files, wiki, cards, keys', 'Always', 'Until you delete it'] } as const;

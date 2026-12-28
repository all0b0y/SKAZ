import type { IconName } from '../ui';
import type { SettingsSection } from '../state/ui';
import { WIKI_TERMS_KEYWORDS } from './wikiTerms';

export interface SectionDef {
  id: SettingsSection;
  label: string;
  icon: IconName;
}

export const SECTION_LABEL: Record<SettingsSection, string> = {
  conn: 'Agents & models',
  local: 'On this computer',
  lang: 'Language',
  window: 'Window',
  models: 'Defaults',
  rec: 'Recording & speech',
  wiki: 'Wiki',
  skills: 'Tools',
  me: 'ME Graph',
  storage: 'Storage',
  privacy: 'Privacy',
  look: 'Appearance',
  about: 'About',
  search: 'Search',
};

/** Menu groups (decisions 30/31/34, v17 + v21). */
export const NAV: ReadonlyArray<{ group: string; items: ReadonlyArray<SectionDef> }> = [
  { group: 'Connections', items: [{ id: 'conn', label: SECTION_LABEL.conn, icon: 'link' }, {id:'local',label:SECTION_LABEL.local,icon:'link'}] },
  {
    group: 'Work',
    items: [
      { id: 'models', label: SECTION_LABEL.models, icon: 'models' },
      { id: 'rec', label: SECTION_LABEL.rec, icon: 'mic' },
      { id: 'wiki', label: SECTION_LABEL.wiki, icon: 'wiki' },
      { id: 'skills', label: SECTION_LABEL.skills, icon: 'skills' },
      // N6 decision 1: «Я» — one place for what agents know about you and how to work with you.
      { id: 'me', label: SECTION_LABEL.me, icon: 'me' },
    ],
  },
  {
    group: 'App',
    items: [
      { id: 'storage', label: SECTION_LABEL.storage, icon: 'storage' },
      { id: 'privacy', label: SECTION_LABEL.privacy, icon: 'privacy' },
      { id: 'look', label: SECTION_LABEL.look, icon: 'appearance' },
      {id:'lang',label:SECTION_LABEL.lang,icon:'wiki'},
      {id:'window',label:SECTION_LABEL.window,icon:'settings'},
      { id: 'about', label: SECTION_LABEL.about, icon: 'about' },
      // N7: the last section of the menu — the global rules every chat's web search starts from.
      { id: 'search', label: SECTION_LABEL.search, icon: 'web' },
    ],
  },
];

export interface RowDef {
  id: string;
  section: SettingsSection;
  group: string;
  label: string;
  hint?: string;
  /** Extra words the search matches (synonyms). */
  keywords?: string;
}

/**
 * Every settings row, in display order. The search reads this table; each section renders its
 * rows from it, so a row cannot be findable but missing (or the reverse).
 */
export const ROWS: ReadonlyArray<RowDef> = [
  // Accounts & keys
  { id: 'agent-codex', section: 'conn', group: 'Agent', label: 'Codex', hint: 'ChatGPT subscription', keywords: 'openai chatgpt login sign in' },
  { id: 'agent-claude', section: 'conn', group: 'Agent', label: 'Claude Code', hint: 'Claude subscription or Anthropic key', keywords: 'anthropic login sign in' },
  { id: 'agent-hermes', section: 'conn', group: 'Agent', label: 'Hermes Agent', hint: 'Subscriptions and API keys, added through Hermes', keywords: 'nous provider providers subscription api key sign in openrouter anthropic gemini deepseek fallback order' },
  { id: 'agent-opencode', section: 'conn', group: 'Agent', label: 'OpenCode', hint: 'Model providers you sign in to through OpenCode', keywords: 'opencode provider providers subscription api key sign in anthropic openai copilot zen' },
  { id: 'agent-updates', section: 'conn', group: 'Agent', label: 'Check for agent updates automatically', hint: 'Once a day while SKAZ is open; only version numbers are asked for', keywords: 'update updates upgrade new version codex claude hermes opencode skip' },
  { id: 'key-openrouter', section: 'conn', group: 'API keys', label: 'OpenRouter', hint: 'Other models with an API key', keywords: 'key token jev' },
  { id: 'key-soniox', section: 'conn', group: 'API keys', label: 'Soniox', hint: 'Live recording and translation', keywords: 'key speech asr' },
  { id: 'local-whisper', section: 'local', group: 'On this computer', label: 'Whisper on this computer', hint: 'Works without internet', keywords: 'local offline speech asr download' },
  { id: 'local-decisions', section: 'local', group: 'On this computer', label: 'Decision model on this computer', hint: 'Where to file, whether to merge pages — without sending data', keywords: 'local download llama' },
  // Models
  // Models screen v2 (2026-10-20): grouped by purpose — Chats / Wiki / Recordings.
  { id: 'default-agent', section: 'models', group: 'Chats', label: 'Default agent', hint: 'For new chats; any chat can change it', keywords: 'codex claude hermes engine' },
  { id: 'chat-model', section: 'models', group: 'Chats', label: 'Chat model', hint: 'Change it in the message field; each agent keeps its last choice', keywords: 'model effort reasoning last remembered' },
  { id: 'picker-models', section: 'models', group: 'Chats', label: 'Models in the picker', hint: 'Which agents, providers and models the message field lists; favourites on top', keywords: 'edit models visible hidden show hide favorites favourites star providers' },
  { id: 'wiki-model', section: 'models', group: 'Wiki', label: 'Wiki model', hint: 'Notes, concepts, connections · new jobs only', keywords: 'model effort reasoning summary pages notes' },
  { id: 'wiki-budget', section: 'models', group: 'Wiki', label: 'Wiki budget per material', hint: 'Characters to and from the model for one material, its connections included. When reached, it pauses with Continue', keywords: 'budget limit characters spend cost usage pause continue' },
  { id: 'decisions', section: 'models', group: 'Wiki', label: 'Wiki decisions', hint: 'Where to file a material, whether to merge or link pages', keywords: 'openrouter jev local system one' },
  { id: 'recognition-check', section: 'models', group: 'Recordings', label: 'Recognition check', hint: 'Finds recognition errors in recordings', keywords: 'model effort corrections agent off' },
  // Recording & speech
  { id: 'mic', section: 'rec', group: 'Sound', label: 'Microphone', hint: 'Default for new recordings', keywords: 'input device level permission' },
  { id: 'system-audio', section: 'rec', group: 'Sound', label: 'Computer audio', hint: 'Record together with the microphone (Zoom, video)', keywords: 'system sound permission' },
  { id: 'asr-service', section: 'rec', group: 'Recognition', label: 'Service', hint: 'Soniox or on this computer', keywords: 'speech recognition asr whisper soniox' },
  { id: 'soniox-consent', section: 'rec', group: 'Recognition', label: 'Send audio to Soniox', hint: 'Needed for Soniox; you can take it back at any time', keywords: 'privacy consent cloud soniox audio permission' },
  { id: 'speech-model', section: 'rec', group: 'Recognition', label: 'Speech model on this computer', hint: 'Whisper files for recognition without internet', keywords: 'local whisper offline delete remove disk space download' },
  { id: 'speech-languages', section: 'rec', group: 'Recognition', label: 'Speech languages', hint: 'A hint for recognition', keywords: 'language languages' },
  { id: 'translate-default', section: 'rec', group: 'Recognition', label: 'Default translation', keywords: 'translate language' },
  // Wiki
  { id: 'wiki-language', section: 'wiki', group: 'Content', label: 'Wiki language', hint: 'Original terms stay in brackets', keywords: 'language' },
  { id: 'auto-files', section: 'wiki', group: 'Content', label: 'New files and links → wiki', keywords: 'automatic add' },
  { id: 'auto-text', section: 'wiki', group: 'Content', label: 'Pasted text → wiki', keywords: 'automatic add' },
  { id: 'auto-notes', section: 'wiki', group: 'Content', label: 'Write notes automatically', hint: 'You can write notes later from the material', keywords: 'notes automatic write' },
  { id: 'auto-fix', section: 'wiki', group: 'Upkeep', label: 'Fix recognition automatically', hint: 'Doubtful places are only highlighted', keywords: 'corrections' },
  { id: 'bg-links', section: 'wiki', group: 'Upkeep', label: 'Find connections in the background', hint: 'When the app is idle, with your permission', keywords: 'links graph' },
  { id: 'links-now', section: 'wiki', group: 'Upkeep', label: 'Find connections now', keywords: 'links graph run' },
  { id: 'study-new', section: 'wiki', group: 'Study', label: 'New cards per day', hint: 'For each folder; the rest wait for another day', keywords: 'flashcards cards deck review fsrs limit learn' },
  // The wiki legend (wiki-terms v1 A): the search finds this row by any term's name or meaning.
  { id: 'wiki-terms', section: 'wiki', group: 'Help', label: 'Wiki terms', hint: 'What each label on a wiki page means', keywords: WIKI_TERMS_KEYWORDS },
  // Skills (0.3.1 H3): SKAZ's own skills folder only
  { id: 'humanizer', section: 'skills', group: 'Writing', label: 'Humanizer', hint: 'Writes like a person: no filler, no AI tells. Used only in ordinary chat replies, not wiki processing, cards or tests. Quotes from sources are never changed. v3.1.0 · MIT · github.com/blader/humanizer', keywords: 'skills writing ai style tells filler human natural' },
  { id: 'skill-codex', section: 'skills', group: 'Applies to', label: 'Codex', keywords: 'humanizer skills loaded status' },
  { id: 'skill-claude', section: 'skills', group: 'Applies to', label: 'Claude Code', keywords: 'humanizer skills loaded status' },
  { id: 'skill-hermes', section: 'skills', group: 'Applies to', label: 'Hermes Agent', keywords: 'humanizer skills loaded status' },
  { id: 'skill-opencode', section: 'skills', group: 'Applies to', label: 'OpenCode', keywords: 'humanizer skills loaded status' },
  // Me (N6 «Я»): the master switch; the skills are listed below it (MeSkills), found by these words too.
  { id: 'me-enabled', section: 'me', group: '', label: 'Use Me in chats', hint: 'Off: nothing of Me goes to any agent, and agents can’t change it', keywords: 'me profile memory remember remembered personal about me how to work with me search preferences skills undo versions' },
  // Storage
  { id: 'lib-folder', section: 'storage', group: 'Library', label: 'Folder', hint: 'Materials and wiki are plain .md files', keywords: 'library path location documents' },
  { id: 'obsidian', section: 'storage', group: 'Library', label: 'Open in Obsidian', hint: 'The library folder opens as an Obsidian vault; SKAZ adds it to Obsidian’s vaults the first time.', keywords: 'vault obsidian markdown' },
  { id: 'export', section: 'storage', group: 'Library', label: 'Export', hint: 'The whole wiki and materials as plain .md, sources as footnotes', keywords: 'markdown backup copy folder footnotes' },
  // Privacy
  { id: 'p-soniox', section: 'privacy', group: 'Where data goes', label: 'Soniox', keywords: 'privacy data cloud' },
  { id: 'p-agent', section: 'privacy', group: 'Where data goes', label: 'Your agent', hint: 'Codex, Claude Code or Hermes Agent', keywords: 'privacy data cloud' },
  { id: 'p-openrouter', section: 'privacy', group: 'Where data goes', label: 'OpenRouter', keywords: 'privacy data cloud' },
  { id: 'p-local', section: 'privacy', group: 'Where data goes', label: 'On this computer', keywords: 'privacy local' },
  // N6 decision 9: an agent's session of a chat lives as long as the chat.
  { id: 'p-sessions', section: 'privacy', group: 'Chats', label: 'Agent conversations', hint: 'Each agent keeps a copy of a chat’s conversation in SKAZ’s folder while the chat exists; deleting the chat deletes it.', keywords: 'privacy session sessions history chat delete codex claude hermes opencode copy' },
  { id: 'log', section: 'privacy', group: '', label: 'Activity log', hint: 'Without conversation text or keys', keywords: 'logs' },
  // Appearance
  { id:'provider-icons',section:'look',group:'Look',label:'Model icons',hint:'In colour, in the accent colour, or plain',keywords:'icons logos provider model colour accent' },
  { id: 'theme', section: 'look', group: 'Look', label: 'Theme', keywords: 'dark light mode colour color appearance' },
  { id: 'base', section: 'look', group: 'Look', label: 'Base', hint: 'The surfaces of both themes', keywords: 'background surface palette milk paper slate sand colour color appearance preset' },
  { id: 'accent', section: 'look', group: 'Look', label: 'Accent', hint: 'Focus, buttons and active items; links keep their underline', keywords: 'colour color highlight ink clay petrol plum slate appearance preset' },
  { id: 'text-size', section: 'look', group: 'Look', label: 'Text size', keywords: 'font scale zoom' },
  { id: 'chat-text-size', section: 'look', group: 'Look', label: 'Chat text size', hint: 'Messages, replies and the message field', keywords: 'font scale zoom composer draft chat' },
  { id: 'density', section: 'look', group: 'Look', label: 'Density', hint: 'Spacing, row height and reading line height', keywords: 'compact spacious comfortable spacing padding rows appearance preset' },
  {id:'reader-view',section:'look',group:'Reader',label:'Reading view',keywords:'article book reading'},
  {id:'animals',section:'look',group:'Animals',label:'Animals',hint:'On the home screen, empty pages, the window edges and in Study. Off removes them everywhere.',keywords:'butterflies moths koi animals'},
  {id:'species',section:'look',group:'Animals',label:'Which animals',hint:'Only these appear anywhere in SKAZ',keywords:'butterflies moths koi jellyfish dragonflies cranes'},
  {id:'animal-size',section:'look',group:'Animals',label:'Animal size',hint:'Each animal is drawn large and laid onto the grid at this size',keywords:'animals size'},
  {id:'animal-count',section:'look',group:'Animals',label:'How many animals',keywords:'animals count'},
  { id: 'motion', section: 'look', group: 'Motion & sound', label: 'Motion', hint: 'Off also stops transitions. The system’s Reduce motion always wins', keywords: 'animation animations reduce reduced calm transitions effects appearance preset' },
  { id: 'sounds', section: 'look', group: 'Motion & sound', label: 'Sounds', hint: 'Answer ready, import done, errors. Never while recording the computer’s sound', keywords: 'sound sounds audio notification chime appearance' },
  { id: 'ui-language', section: 'lang', group: '', label: 'Interface language', hint: 'Answer and wiki language are set separately', keywords: 'english' },
  // About
  {id:'glass',section:'window',group:'Frame',label:'See-through frame',hint:'The sidebar and title bar let your desktop show through, softly blurred. The page you read stays solid.',keywords:'transparent translucent vibrancy'},
  {id:'glass-field',section:'window',group:'Frame',label:'Glass message field',hint:'Answers stay visible as they scroll under the field',keywords:'transparent blur composer'},
  {id:'measure',section:'window',group:'Reading',label:'Line length',hint:'How wide text runs in chats, the wiki and the reader',keywords:'width narrow wide'},
  {id:'rows',section:'window',group:'Reading',label:'Rows',keywords:'table rectangle card'},
  { id: 'close-quits', section: 'window', group: 'Window', label: 'Closing the window quits SKAZ', hint: 'Off: SKAZ keeps running in the menu bar or tray; quit it from there', keywords: 'tray menu bar background close quit exit window hide' },
  { id: 'version', section: 'about', group: '', label: 'Version', keywords: 'about' },
  { id: 'updates', section: 'about', group: '', label: 'Updates', hint: 'From GitHub releases, checked at start and once a day', keywords: 'update check new version install download release' },
  { id: 'github', section: 'about', group: '', label: 'GitHub', keywords: 'source code repository' },
  // Science & Explore (0.4.0 F4)
  { id: 'science-enabled', section: 'search', group: 'Scientific sources', label: 'Scientific papers & preprints', hint: 'OpenAlex, arXiv and Crossref. Only topics, DOIs and IDs leave this computer — never your notes, chats or material text.', keywords: 'science openalex arxiv crossref preprints papers articles consent egress privacy research explore' },
  { id: 'openalex-key', section: 'search', group: 'Scientific sources', label: 'OpenAlex key', hint: 'Optional free key for full text · stored in your secret store', keywords: 'openalex key api token tei full text secret' },
  { id: 'science-journal', section: 'search', group: 'Scientific sources', label: 'Requests journal', hint: 'What was sent to OpenAlex, arXiv and Crossref — topics, DOIs and IDs only', keywords: 'journal requests egress log history outgoing outbound science openalex arxiv crossref' },
  { id: 'weekly-check', section: 'search', group: 'Weekly check', label: 'Weekly check', hint: 'Checks scientific sources and your wiki once a week · new versions, retractions, contradictions', keywords: 'weekly check schedule maintenance updates retractions versions contradictions background freshness' },
  // Search (N7): every chat starts from these; a chat changes them from the message field.
  { id: 'search-beta', section: 'search', group: 'Experimental', label: 'Beta search features', hint: 'Turn on Only these sites and Preferred sites for all chats. Switching off pauses these rules and keeps your lists.', keywords: 'only only these sites prefer preferred preferred sites beta experimental web search' },
  { id: 'search-never', section: 'search', group: 'Never search', label: 'Blocked sites', hint: 'Always, in every chat. Links from these sites are removed before the agent sees them.', keywords: 'web search block blocked forbid never sites domains internet' },
  { id: 'search-only', section: 'search', group: 'Search only', label: 'Only these sites', hint: 'Set a default list for chats. You can change it for one chat from the message field.', keywords: 'web search allow allowed only list sites domains internet' },
  { id: 'search-prefer', section: 'search', group: 'Prefer', label: 'Preferred sites', hint: 'A hint to the agent, shown on the search card. It may still search elsewhere.', keywords: 'web search prefer preferred favourite favorite sites scholar arxiv internet' },
];

const fold = (text: string) => text.normalize('NFKD').replaceAll(/\p{M}/gu, '').toLocaleLowerCase();

/** Rows whose label, hint, group, section or keywords contain every word of the query. */
export function searchRows(query: string): Array<RowDef> {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) { return []; }
  return ROWS.filter((row) => {
    const hay = fold([row.label, row.hint ?? '', row.group, SECTION_LABEL[row.section], row.keywords ?? ''].join(' '));
    return words.every((w) => hay.includes(w));
  });
}

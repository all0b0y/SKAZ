import type { KbAgent } from '../../api/kb/types.gen';
import { AccountGroups, SetupCommand } from './AccountGroups';
import type { TakeSetupRequest } from './AccountGroups';
import { AgentTiles } from './AgentTiles';
import { Select } from '../ui/Select';
import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import { ToolsSettings } from './ToolsSettings';
import { NewCardsRow } from '../study/StudySettingsRow';
import { Banner, Button, Icon, Modal, PathText, Segmented } from '../ui';
import { usePrefs, useLibrary, useAgents, useServices, useSettings, useUi } from '../state/context';
import type { SettingsSection } from '../state/ui';
import type { ThemePref } from '../state/prefs';
import { useProblems } from '../shell/problems';
import {
  AgentRow, AsrRow, BackgroundLinksRow, ChatModelRow, DecisionsRow, FindLinksNowRow, HealthPlates, KeyRow,
  Licenses, LocalDecisionsRow, LocalWhisperRow, NotYet, PrivacyRow, SkillEngineRow, SkillSwitchRow, SonioxConsentRow,
  SpeechLanguagesRow, SpeechModelRow,
  TranslationRow, VersionRow,
  WikiLanguageRow, WikiModelNote, WikiModelRow, WikiSwitchRow,
} from './LiveRows';
import { EngineBadge } from '../ui/EngineBadge';
import { ActivityLogRow } from './ActivityLog';
import { MicRow, SystemAudioRow } from './SoundRows';
import { RecognitionCheckRow } from './RecognitionCheckRow';
import { WikiBudgetRow } from './WikiBudgetRow';
import { ExportRow } from './ExportRow';
import { ObsidianRow } from '../document/fileActions';
import { UpdatesRow } from './UpdatesRow';
import { CloseQuitsRow } from './CloseQuitsRow';
import { HermesProviders } from './HermesProviders';
import { AgentUpdatesRow, useAgentUpdatesDot } from './AgentUpdates';
import { WikiTermsShowButton } from '../wiki/WikiTermsButton';
import type { EngineId } from '../api/names';
import { NAV, ROWS, SECTION_LABEL, searchRows } from './schema';
import type { RowDef } from './schema';
import { version as appVersion } from '../../../../package.json';
import { MeIntro, MeSkills, MeStorageNote, MeSwitchRow } from '../me/MeSection';
import { MeGraphSection } from '../me/MeGraphSection';
import { isGraphMe } from '../me/api';
import { SearchRowControl, SearchRowList, SEARCH_ROWS } from '../searchRules/SearchSettings';
import { useSearchSettings } from '../searchRules/sites';
import { AccentRow, BaseRow, DensityRow, MotionRow, PresetGallery, SoundsRow, TextSizeRow } from './Appearance';
import { OpenAlexKeyRow, ScienceJournalRow, ScienceSwitchRow, WeeklyCheckRow } from './SearchSection';

/**
 * The control of one settings row: live backend data where the route exists (S3/W2/B7 via
 * `LiveRows`), an honest "Not connected yet" where it does not — never a dummy button.
 */
type OpenSetup = (input: 'keyboard' | 'pointer') => void;

function RowControl({ row, onSetup }: { row: RowDef; onSetup: OpenSetup }) {
  const { prefs } = useServices();
  const theme = usePrefs((s) => s.theme);

  const library = useLibrary((s) => s.library);
  const setLibrarySetupOpen = useUi((s) => s.setLibrarySetupOpen);
  switch (row.id) {
    case 'agent-codex': return <AgentRow engine="codex" />;
    case 'agent-claude': return <AgentRow engine="claude_code" />;
    case 'agent-hermes': return <AgentRow engine="hermes" />;
    case 'agent-opencode': return <AgentRow engine="opencode" />;
    case 'agent-updates': return <AgentUpdatesRow label={row.label} />;
    case 'key-openrouter': return <KeyRow provider="openrouter" />;
    case 'key-soniox': return <KeyRow provider="soniox" />;
    case 'local-whisper': return <LocalWhisperRow />;
    case 'local-decisions': return <LocalDecisionsRow />;
    case 'default-agent': return <AgentTiles label={row.label} onSetup={onSetup} />;
    case 'chat-model': return <ChatModelRow />;
    case 'picker-models': return <PickerModelsRow />;
    case 'wiki-model': return <WikiModelRow label={row.label} />;
    case 'wiki-budget': return <WikiBudgetRow label={row.label} />;
    case 'decisions': return <DecisionsRow label={row.label} />;
    case 'recognition-check': return <RecognitionCheckRow label={row.label} />;
    case 'mic': return <MicRow />;
    case 'system-audio': return <SystemAudioRow label={row.label} />;
    case 'asr-service': return <AsrRow label={row.label} />;
    case 'soniox-consent': return <SonioxConsentRow label={row.label} />;
    case 'speech-model': return <SpeechModelRow />;
    case 'speech-languages': return <SpeechLanguagesRow />;
    case 'translate-default': return <TranslationRow />;
    case 'wiki-language': return <WikiLanguageRow />;
    case 'auto-files': return <WikiSwitchRow field="auto_add_files_links" label={row.label} />;
    case 'auto-text': return <WikiSwitchRow field="auto_add_text" label={row.label} />;
    case 'auto-notes': return <WikiSwitchRow field="write_notes_automatically" label={row.label} />;
    case 'auto-fix': return <WikiSwitchRow field="auto_corrections" label={row.label} />;
    case 'bg-links': return <BackgroundLinksRow label={row.label} />;
    case 'links-now': return <FindLinksNowRow />;
    case 'study-new': return <NewCardsRow label={row.label} />;
    case 'wiki-terms': return <WikiTermsShowButton />;
    case 'humanizer': return <SkillSwitchRow skillId="humanizer" label={row.label} />;
    case 'skill-codex': return <SkillEngineRow skillId="humanizer" engine="codex" />;
    case 'skill-claude': return <SkillEngineRow skillId="humanizer" engine="claude_code" />;
    case 'skill-hermes': return <SkillEngineRow skillId="humanizer" engine="hermes" />;
    case 'skill-opencode': return <SkillEngineRow skillId="humanizer" engine="opencode" />;
    case 'me-enabled': return <MeSwitchRow label={row.label} />;
    case 'science-enabled': return <ScienceSwitchRow label={row.label} />;
    case 'openalex-key': return <OpenAlexKeyRow label={row.label} />;
    case 'science-journal': return <ScienceJournalRow />;
    case 'weekly-check': return <WeeklyCheckRow label={row.label} />;
    case 'search-beta': case 'search-never': case 'search-only': case 'search-prefer': return <SearchRowControl id={row.id} label={row.label} />;
    // N6 decision 9: a statement, nothing to switch (no "one-off sessions" option).
    case 'p-sessions': return null;
    case 'lib-folder':
      if (library?.state === 'ready' || library?.state === 'unavailable') {
        return (
          <>
            <PathText path={library.root ?? ''} />
            <Button size="sm" onClick={() => setLibrarySetupOpen(true)}>Change…</Button>
          </>
        );
      }
      return (
        <>
          <span className="kb-warn-text">Not connected</span>
          <Button size="sm" variant="fill" onClick={() => setLibrarySetupOpen(true)}>Choose…</Button>
        </>
      );
    case 'export':
      return <ExportRow />;
    case 'obsidian':
      return <ObsidianRow />;
    case 'p-soniox':
      return <PrivacyRow rowId={row.id} fallback="sound of recordings, when Soniox is chosen" />;
    case 'p-agent':
      return <PrivacyRow rowId={row.id} fallback="material text in your questions and while building the wiki" />;
    case 'p-openrouter':
      return <PrivacyRow rowId={row.id} fallback="only if you choose it" />;
    case 'p-local':
      return <PrivacyRow rowId={row.id} fallback="everything else" />;
    case 'theme':
      return (
        <Segmented<ThemePref> label="Theme" value={theme} size="sm" onChange={(v) => prefs.getState().set({ theme: v })}
          options={[{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} />
      );
    case 'text-size': return <TextSizeRow field="textSize" label={row.label} />;
    case 'chat-text-size': return <TextSizeRow field="chatTextSize" label={row.label} />;
    case 'base': return <BaseRow />;
    case 'accent': return <AccentRow />;
    case 'density': return <DensityRow />;
    case 'motion': return <MotionRow />;
    case 'sounds': return <SoundsRow />;
    case 'log':
      return <ActivityLogRow />;
    case 'ui-language':
      return <span className="kb-muted">English</span>;
    case 'version':
      return <VersionRow fallback={appVersion} />;
    case 'updates':
      return <UpdatesRow />;
    case 'close-quits':
      return <CloseQuitsRow label={row.label} />;
    case 'github':
      return (
        <a className="kb-link" href="https://github.com/all0b0y/SKAZ" target="_blank" rel="noreferrer noopener">
          all0b0y/SKAZ<Icon name="external" size={12} />
        </a>
      );
    default:
      return <NotYet />;
  }
}

/** Settings → Models → "Models in the picker" (0.3.1 K4; models screen v2): one "Edit models…" button on
 *  the label's line, like the mock-up — no count beside it. */
function PickerModelsRow() {
  const openEditModels = useUi((s) => s.openEditModels);
  return <Button size="sm" icon="editModels" onClick={() => openEditModels({ readyOnly: true })}>Edit models…</Button>;
}

const ENGINE_OF_ROW = new Map<string, EngineId>([
  ['agent-codex', 'codex'], ['agent-claude', 'claude_code'], ['agent-hermes', 'hermes'], ['agent-opencode', 'opencode'],
  ['skill-codex', 'codex'], ['skill-claude', 'claude_code'], ['skill-hermes', 'hermes'], ['skill-opencode', 'opencode'],
]);

function Row({ row, onSetup, account }: { row: RowDef; onSetup: OpenSetup; account?: KbAgent }) {
  const labelId = useId();
  const engine = ENGINE_OF_ROW.get(row.id);
  const searchRow = SEARCH_ROWS.find((id) => id === row.id);
  return (
    <div className="kb-srow" data-row={row.id} data-account={account?.id} role="group" aria-labelledby={labelId}>
      {account && <EngineBadge engine={account.id} size={18} />}
      <div className="kb-srow__text">
        <div id={labelId} className="kb-srow__label">{engine && !account && <EngineBadge engine={engine} />}{account?.name ?? row.label}</div>
        {row.hint && <div className="kb-srow__hint">{row.hint}</div>}
        {row.id === 'wiki-model' && <WikiModelNote />}
      </div>
      <div className="kb-srow__control"><RowControl row={row} onSetup={onSetup} /></div>
      {account && <SetupCommand agent={account} />}
      {row.id === 'agent-hermes' && <HermesProviders />}
      {searchRow && <SearchRowList id={searchRow} />}
    </div>
  );
}

function groupsOf(rows: ReadonlyArray<RowDef>): Array<{ title: string; rows: Array<RowDef> }> {
  const out: Array<{ title: string; rows: Array<RowDef> }> = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (last && last.title === row.group) { last.rows.push(row); }
    else { out.push({ title: row.group, rows: [row] }); }
  }
  return out;
}

function StorageBanner() {
  const library = useLibrary((s) => s.library);
  const libraryLoad = useLibrary((s) => s.libraryLoad);
  const libraryError = useLibrary((s) => s.libraryError);
  const { library: store } = useServices();
  const setLibrarySetupOpen = useUi((s) => s.setLibrarySetupOpen);
  const [busy, setBusy] = useState(false);
  if (libraryLoad === 'error') {
    return (
      <Banner tone="error" title="Couldn’t read the library state."
        actions={<Button size="sm" variant="fill" icon="retry" onClick={() => void store.getState().loadLibrary()}>Try again</Button>}>
        {libraryError}
      </Banner>
    );
  }
  if (library?.state === 'not_configured') {
    return (
      <Banner tone="warning" title="The library isn’t connected."
        actions={<Button size="sm" variant="fill" onClick={() => setLibrarySetupOpen(true)}>Choose where to keep it</Button>}>
        Until it is, materials can’t be added and the wiki stays empty. Settings still work.
      </Banner>
    );
  }
  if (library?.state === 'unavailable') {
    return (
      <Banner tone="error" title="The library folder is unavailable."
        actions={(
          <>
            <Button size="sm" variant="fill" icon="retry" busy={busy}
              onClick={() => {
                  setBusy(true);
                  void store.getState().retry().then(() => setBusy(false));
                }}>Try again</Button>
            <Button size="sm" onClick={() => setLibrarySetupOpen(true)}>Choose another place</Button>
          </>
        )}>
        {library.reason} Materials and the wiki can’t be opened until it is back. Nothing was deleted.
      </Banner>
    );
  }
  return null;
}

/** When a switch takes effect (H3): from the next answer; running answers finish as they started. */
function SkillsNote() {
  const on = useSettings((s) => s.skills.value?.skills.find((k) => k.id === 'humanizer')?.enabled);
  if (on === undefined) { return null; }
  return (
    <p className="kb-shint">
      {on ? 'Turning it off applies from the next answer; running answers finish as they started.'
        : 'Off: agents write without Humanizer from the next answer.'}
    </p>
  );
}

function visibleSearchRows(rows: ReadonlyArray<RowDef>, beta: boolean, catalog: ReadonlySet<EngineId>): Array<RowDef> {
  return rows.filter(row => {
    const engine = ENGINE_OF_ROW.get(row.id);
    return (!row.id.startsWith('agent-') || !engine || catalog.has(engine))
      && (beta || (row.id !== 'search-only' && row.id !== 'search-prefer'));
  });
}

function SectionBody({ section, onSetup, takeSetupRequest, catalog }: { section: SettingsSection; onSetup: OpenSetup; takeSetupRequest: TakeSetupRequest; catalog: ReadonlySet<EngineId> }) {
  const { client } = useServices();
  const beta = useSearchSettings(client, (s) => s.rules?.beta ?? false);
  const me = useSettings((s) => s.me.value);
  if (section === 'skills') { return <ToolsSettings humanizerDetails={<>
    <p>{ROWS.find(row => row.id === 'humanizer')?.hint}</p>
    <section aria-label="Applies to">{ROWS.filter(row => row.id.startsWith('skill-')).map(row => <Row key={row.id} row={row} onSetup={onSetup} />)}</section>
    <SkillsNote />
  </>} />; }
  if (section === 'me' && isGraphMe(me)) { return <MeGraphSection view={me} />; }
  const rows = visibleSearchRows(ROWS.filter(r => r.section === section
    && !(section === 'models' && (r.id === 'chat-model' || r.id === 'picker-models'))
    && !(section === 'conn' && r.id.startsWith('agent-') && r.id !== 'agent-updates')), beta, catalog);
  return (
    <>
      {section === 'storage' && <StorageBanner />}
      <HealthPlates section={section} />
      {section === 'me' && <MeIntro />}
      {section === 'look' && <PresetGallery />}
      {section === 'conn' && <AccountGroups takeSetupRequest={takeSetupRequest} renderRow={agent => {
        const row = ROWS.find(r => r.section === 'conn' && ENGINE_OF_ROW.get(r.id) === agent.id);
        return row && <Row row={row} account={agent} onSetup={onSetup} />;
      }} />}
      {groupsOf(rows).map((g, i) => (
        <section key={`${g.title}-${i}`} className="kb-sgroup" aria-label={g.title || undefined}>
          {g.title && <h4 className="kb-sgroup__title">{g.title}</h4>}
          {g.rows.map((row) => <Row key={row.id} row={row} onSetup={onSetup} />)}
        </section>
      ))}
      {section === 'models' && (
        <p className="kb-snote"><Icon name="warning" size={14} />If the chosen model is unavailable, SKAZ says so and never switches to another on its own.</p>
      )}
      {section === 'about' && <Licenses />}
      {section === 'me' && <MeSkills />}
      {section === 'me' && <MeStorageNote />}
    </>
  );
}

/** Settings window (decision 30): modal over the app, ⌘, opens it; flat list layout (decision 31). */
export function SettingsModal() {
  const open = useUi((s) => s.settingsOpen);
  const section = useUi((s) => s.settingsSection);
  const close = useUi((s) => s.closeSettings);
  const setSection = useUi((s) => s.setSettingsSection);
  const problems = useProblems();
  const { settings, agents, client } = useServices();
  const beta = useSearchSettings(client, (s) => s.rules?.beta ?? false);

  // Fresh live data each time the window opens (cheap reads; the backend owns the truth).
  useEffect(() => {
    if (!open) { return; }
    const s = settings.getState();
    void s.loadHealth();
    void s.loadKeys();
    void s.loadSpeech();
    void s.loadWiki();
    void s.loadDecisions();
    void s.loadPrivacy();
    void s.loadAbout();
    void s.loadSkills();
    void s.loadMe();
    // Agents: checked by themselves on open (at most every 30 s each; Check forces it).
    agents.getState().autoCheck('open');
  }, [open, settings, agents]);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement | null>(null);
  const agentData = useAgents(s => s.agents);
  const catalog = new Set(agentData?.agents.map(agent => agent.id));
  const setupRequest = useRef<'pointer' | 'keyboard' | null>(null);
  const takeSetupRequest = useCallback(() => {
    const input = setupRequest.current;
    setupRequest.current = null;
    return input;
  }, []);
  const onSetup: OpenSetup = input => { setupRequest.current = input; setQuery(''); setSection('conn'); };
  const results = query.trim() ? visibleSearchRows(searchRows(query), beta, catalog) : null;
  const flagged = new Map(problems.map((p) => [p.section, p.tone] as const));
  const updateSeen = !useAgentUpdatesDot();

  return (
    <Modal open={open} onClose={() => { setQuery(''); close(); }} title="Settings" className="kb-settings" testId="settings" pane="settings"
      initialFocusRef={searchRef}>
      <div className="kb-settings__body">
        <nav className="kb-settings__nav" aria-label="Settings sections">
          <div className="kb-settings__search">
            <Icon name="search" size={14} />
            <label className="kb-visually-hidden" htmlFor="kb-settings-search">Find a setting</label>
            <input
              id="kb-settings-search"
              ref={searchRef}
              type="search"
              placeholder="Find a setting"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); }
              }}
            />
          </div>
          <Select className="kb-settings__section" label="Settings section" value={results ? '' : section}
            onValue={v => {
              const next = NAV.flatMap(group => group.items).find(item => item.id === v);
              if (next) { setQuery(''); setSection(next.id); }
            }} options={[
              ...(results ? [{ value: '', label: 'Search results', disabled: true }] : []),
              ...NAV.flatMap(group => group.items.map(item => ({
                value: item.id, group: group.group,
                label: item.label + (flagged.has(item.id) ? ' · needs attention' : !updateSeen && item.id === 'conn' ? ' · update' : ''),
              }))),
            ]} />
          {NAV.map((g) => (
            <Fragment key={g.group}>
              <h3 className="kb-settings__group">{g.group}</h3>
              <ul className="kb-settings__items">
                {g.items.map((item) => {
                  const current = !results && item.id === section;
                  const tone = flagged.get(item.id);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className={`kb-row${current ? ' is-current' : ''}`}
                        aria-current={current ? 'page' : undefined}
                        data-settings-section={item.id}
                        onClick={() => { setQuery(''); setSection(item.id); }}
                      >
                        <Icon name={item.icon} size={16} className="kb-row__icon" />
                        <span className="kb-row__text">{item.label}</span>
                        {tone && <span className={`kb-dot kb-dot--${tone}`} aria-label="Needs attention" role="img" />}
                        {!tone && !updateSeen && item.id === 'conn' && <span className="kb-dot kb-dot--update" aria-label="Agent update available" role="img" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </Fragment>
          ))}
        </nav>
        <div className="kb-settings__content">
          {results ? (
            <>
              <h3 className="kb-settings__title">Search</h3>
              <p role="status" className="kb-visually-hidden">
                {results.length === 1 ? '1 setting found' : `${results.length} settings found`}
              </p>
              {results.length === 0 ? (
                <p className="kb-muted">No settings match “{query.trim()}”.</p>
              ) : groupsOf(results.map((r) => ({ ...r, group: SECTION_LABEL[r.section] }))).map((g) => (
                <section key={g.title} className="kb-sgroup" aria-label={g.title}>
                  <h4 className="kb-sgroup__title">{g.title}</h4>
                  {g.rows.map(({ id }) => {
                    const row = ROWS.find((r) => r.id === id);
                    return row && <Row key={id} row={row} onSetup={onSetup} />;
                  })}
                </section>
              ))}
            </>
          ) : (
            <>
              <h3 className="kb-settings__title">{SECTION_LABEL[section]}</h3>
              <SectionBody section={section} catalog={catalog} takeSetupRequest={takeSetupRequest} onSetup={onSetup} />
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

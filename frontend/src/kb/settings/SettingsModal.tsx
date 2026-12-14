import { PaperIcon } from '../paper/Icon';
import { PaperControls } from '../ui/Controls';
import { transition } from '../paper/transition';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { ManageAgent } from './ManageAgent';
import { ToolsSettings } from './ToolsSettings';
import { NewCardsRow } from '../study/StudySettingsRow';
import { AnimalChips } from '../home/Animals';
import { Banner, Button, Icon, PathText, Segmented } from '../ui';
import { useAgents, usePrefs, useLibrary, useServices, useSettings, useUi } from '../state/context';
import type { SettingsSection } from '../state/ui';
import type { ThemePref } from '../state/prefs';
import { useProblems } from '../shell/problems';
import {
  AgentRow, AsrRow, BackgroundLinksRow, ChatModelRow, DecisionsRow, DefaultAgentRow, FindLinksNowRow, HealthPlates, KeyRow,
  Licenses, LocalDecisionsRow, LocalWhisperRow, PrivacyRow, SkillEngineRow, SkillSwitchRow, SonioxConsentRow,
  SpeechLanguagesRow, SpeechModelRow,
  TranslationRow, VersionRow,
  WikiLanguageRow, WikiModelNote, WikiModelRow, WikiSwitchRow,
  AgentSetupHint,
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
import { ProviderModels } from './ProviderModels';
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

/** Search and section browsing always render the same live control. */
function RowControl({ row }: { row: RowDef }) {
  const { prefs } = useServices();
  const theme = usePrefs((s) => s.theme);
  const view=usePrefs(s=>s.readerView);
  const animals=usePrefs(s=>s.animals);
  const size=usePrefs(s=>s.animalSize);
  const count=usePrefs(s=>s.animalCount);
  const icons=usePrefs(s=>s.providerIcons);
  const glass=usePrefs(s=>s.glass);
  const field=usePrefs(s=>s.glassField);
  const rows=usePrefs(s=>s.rows);
  const measure=usePrefs(s=>s.readerMeasure);
  const set=prefs.getState().set;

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
    case 'local-whisper': return <LocalWhisperRow offerDownload />;
    case 'local-decisions': return <LocalDecisionsRow />;
    case 'default-agent': return <DefaultAgentRow label={row.label} />;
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
    case 'glass': return <button className="switch" role="switch" aria-label={row.label} aria-checked={glass} onClick={()=>set({glass:!glass})}/>;
    case 'glass-field': return <button className="switch" role="switch" aria-label={row.label} aria-checked={field} onClick={()=>set({glassField:!field})}/>;
    case 'measure': return <Segmented<typeof measure> label={row.label} value={measure} onChange={readerMeasure=>set({readerMeasure})} options={[{value:'narrow',label:'Narrow'},{value:'medium',label:'Medium'},{value:'wide',label:'Wide'}]}/>;
    case 'rows': return <Segmented<typeof rows> label={row.label} value={rows} onChange={rows=>set({rows})} options={[{value:'rect',label:'Rectangle'},{value:'card',label:'Card'}]}/>;
    case 'animals': return <button className="switch" role="switch" aria-label="Animals" aria-checked={animals} onClick={()=>set({animals:!animals})}/>;
    case 'species': return <AnimalChips/>;
    case 'animal-size': return <Segmented label={row.label} value={size} options={(['S','M','L','XL'] as const).map(value=>({value,label:value}))} onChange={animalSize=>set({animalSize})}/>;
    case 'animal-count': return <Segmented label={row.label} value={count} options={(['Few','Some','Many'] as const).map(value=>({value,label:value}))} onChange={animalCount=>set({animalCount})}/>;
    case 'provider-icons': return <Segmented<typeof icons> label={row.label} value={icons} options={[{value:'colour',label:'Colour'},{value:'accent',label:'Accent'},{value:'ink',label:'Plain'}]} onChange={providerIcons=>set({providerIcons})}/>;
    case 'reader-view': return <Segmented<typeof view> label={row.label} value={view} options={[{value:'book',label:'Book'},{value:'paper',label:'Article'},{value:'original',label:'Original'}]} onChange={readerView=>set({readerView})}/>;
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
      throw new Error(`Missing control for setting ${row.id}`);
  }
}

/** Settings → Models → "Models in the picker" (0.3.1 K4; models screen v2): one "Edit models…" button on
 *  the label's line, like the mock-up — no count beside it. */
function PickerModelsRow() {
  const openEditModels = useUi((s) => s.openEditModels);
  return <Button size="sm" icon="editModels" onClick={() => openEditModels()}>Edit models…</Button>;
}

const ENGINE_OF_ROW = new Map<string, EngineId>([
  ['agent-codex', 'codex'], ['agent-claude', 'claude_code'], ['agent-hermes', 'hermes'], ['agent-opencode', 'opencode'],
  ['skill-codex', 'codex'], ['skill-claude', 'claude_code'], ['skill-hermes', 'hermes'], ['skill-opencode', 'opencode'],
]);

function Row({ row }: { row: RowDef }) {
  const labelId = useId();
  const animals=usePrefs(s=>s.animals);
  const wide=['species','base','accent','speech-languages','wiki-terms','wiki-budget','default-agent'].includes(row.id);
  const engine = ENGINE_OF_ROW.get(row.id);
  const [managing, setManaging] = useState(false);
  const ready = useAgents(s => engine && row.id.startsWith('agent-')
    ? s.agents?.agents.find(a => a.id === engine && a.state === 'ready') : undefined);
  const manageId = useId();
  const searchRow = SEARCH_ROWS.find((id) => id === row.id);
  const native = typeof window.skaz?.bbProvider === 'function';
  if (native && (row.id === 'agent-claude' || row.id === 'agent-updates' || row.id === 'skill-claude')) { return null; }
  if (!animals && ['species','animal-size','animal-count'].includes(row.id)) {return null;}
  return (
    <div className={'set-row'+(wide?' is-wide':'')+(engine?' s51-a':'')} data-row={row.id} role="group" aria-labelledby={labelId}>
      <div className="set-row__l">
        <b id={labelId}>{engine && <span className="s51-a__m"><EngineBadge engine={engine} /></span>}{row.label}</b>
        {row.hint && <small>{row.hint}</small>}
        {row.id === 'wiki-model' && <WikiModelNote />}
      </div>
      <div className="set-row__c">
        <RowControl row={row} />
        {ready && <Button size="sm" variant="quiet" aria-expanded={managing} aria-controls={managing ? manageId : undefined}
          onClick={() => setManaging(open => !open)}>{managing ? 'Close' : 'Manage'}</Button>}
      </div>
      {ready && managing && <ManageAgent id={manageId} agent={ready} />}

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

function visibleSearchRows(rows: ReadonlyArray<RowDef>, beta: boolean): Array<RowDef> {
  return rows.filter((row) => beta || (row.id !== 'search-only' && row.id !== 'search-prefer'));
}

function SectionBody({ section }: { section: SettingsSection }) {
  const { client } = useServices();
  const beta = useSearchSettings(client, (s) => s.rules?.beta ?? false);
  const me = useSettings((s) => s.me.value);
  const hermes=useAgents(s=>s.agents?.agents.find(a=>a.id==='hermes'));
  if (section === 'skills') { return <ToolsSettings humanizerDetails={<>
    <p>{ROWS.find(row => row.id === 'humanizer')?.hint}</p>
    <section aria-label="Applies to">{ROWS.filter(row => row.id.startsWith('skill-')).map(row => <Row key={row.id} row={row} />)}</section>
    <SkillsNote />
  </>} />; }
  if (section === 'me' && isGraphMe(me)) { return <MeGraphSection view={me} />; }
  const rows = visibleSearchRows(ROWS.filter((r) => r.section === section ||
    (section==='lang' && ['wiki-language','speech-languages','translate-default'].includes(r.id))), beta);
  return (
    <>

      {section === 'storage' && <StorageBanner />}
      {section!=='conn' && <HealthPlates section={section} />}
      {section === 'me' && <MeIntro />}

      {groupsOf(rows).map((g, i) => (
        <Fragment key={`${g.title}-${i}`}>
          <section className="set-g" aria-label={g.title || undefined}>
            {g.title && <h4 className="set-grp">{g.title==="Agent"?"Agents":g.title}</h4>}
            {section === 'conn' && g.title === 'Agent' && <AgentSetupHint />}
            <div className="set-list">{g.rows.map((row) => <Row key={row.id} row={row} />)}</div>
          </section>
          {section === 'conn' && g.title === 'Agent' && <><ProviderModels />{!window.skaz?.bbProvider && hermes && hermes.state!=='not_installed' && <section className="set-g"><h3 className="set-grp">Connect another provider</h3><HermesProviders /></section>}</>}
        </Fragment>
      ))}
      {section === 'models' && (
        <p className="kb-snote"><Icon name="warning" size={14} />If the chosen model is unavailable, SKAZ says so and never switches to another on its own.</p>
      )}
      {section === 'look' && <PresetGallery />}
      {section === 'about' && <Licenses />}
      {section === 'me' && <MeSkills />}
      {section === 'me' && <MeStorageNote />}
    </>
  );
}

/** The settings section shares the rail with the library. */
export function SettingsModal() {
  const open = useUi((s) => s.settingsOpen);
  const section = useUi((s) => s.settingsSection);
  const close = useUi((s) => s.closeSettings);
  const setSection = useUi((s) => s.setSettingsSection);
  const problems = useProblems();
  const graph = useSettings((s) => isGraphMe(s.me.value));
  const libraryState = useLibrary((s) => s.library?.state);
  const libraryRoot = useLibrary((s) => s.library?.root);
  const sectionName = (id: SettingsSection) => SECTION_LABEL[id];
  const icons:Record<SettingsSection,string>={conn:'bot',local:'link',models:'cpu',rec:'mic',wiki:'book-open',skills:'wrench',me:'user-round',storage:'hard-drive',privacy:'shield-check',look:'palette',lang:'languages',window:'panel-left',about:'info',search:'globe'};
  const { settings, agents, client } = useServices();
  const beta = useSearchSettings(client, (s) => s.rules?.beta ?? false);

  // Library setup can complete while Storage stays open.
  useEffect(() => {
    if (open) { void settings.getState().loadHealth(); }
  }, [open, settings, libraryState, libraryRoot]);

  // Fresh live data each time the window opens (cheap reads; the backend owns the truth).
  useEffect(() => {
    if (!open) { return; }
    const s = settings.getState();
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
  const results = query.trim() ? visibleSearchRows(searchRows(query), beta) : null;
  const flagged = new Map(problems.map((p) => [p.section, p.tone] as const));
  const updateSeen = !useAgentUpdatesDot();

  useEffect(() => {
    if (!open) { return; }

    searchRef.current?.focus({preventScroll:true});
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[aria-modal=true]')) { close(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);
  if (!open) { return null; }
  return (
    <PaperControls.Provider value={true}><section aria-label="Settings" className="kb-settings" data-testid="settings" data-pane="settings">
      <div className="kb-settings__body">
        <nav className="kb-settings__nav kb-side__in" aria-label="Settings sections">
          <div className="sd-head"><h2>Settings</h2></div>
          <div className="field sd-search">
            <PaperIcon name="search" />
            <label className="kb-visually-hidden" htmlFor="kb-settings-search">Find a setting</label>
            <input
              id="kb-settings-search"
              ref={searchRef}
              type="search"
              placeholder="Search settings"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); }
              }}
            />
          </div>
          <select className="kb-settings__section" aria-label="Settings section" value={results ? '' : section}
            onChange={(event) => {
              const next = NAV.flatMap((group) => group.items).find((item) => item.id === event.target.value);
              if (next) { setQuery(''); setSection(next.id); }
            }}>
            {results && <option value="" disabled>Search results</option>}
            {NAV.map((group) => <optgroup key={group.group} label={group.group}>
              {group.items.map((item) => <option key={item.id} value={item.id}>
                {sectionName(item.id)}{flagged.has(item.id) ? ' · needs attention' : !updateSeen && item.id === 'conn' ? ' · update' : ''}
              </option>)}
            </optgroup>)}
          </select>
          <div className="sd-list" id="set-nav">
          {results ? <>
            <div className="sd-group">{results.length} {results.length===1?'row':'rows'}</div>
            {results.map(row=><button key={row.id} className="sd-row set-hit" onClick={()=>{
              setSection(row.section); setQuery('');
              requestAnimationFrame(()=>{
                const el=document.querySelector<HTMLElement>('.set-pg [data-row="'+row.id+'"]');
                el?.scrollIntoView?.({block:'center'});el?.classList.add('flash');
              });
            }}><PaperIcon name={icons[row.section]}/><span className="t"><b>{row.label}</b><small>{sectionName(row.section)} · {row.group}</small></span></button>)}
          </> : NAV.map(g=><Fragment key={g.group}>
            <h3 className="sd-group">{g.group}</h3>
            {g.items.map(item=><button key={item.id} className="sd-row" aria-current={item.id===section} data-settings-section={item.id}
              onClick={()=>transition(()=>{setQuery('');setSection(item.id);})}>
              <PaperIcon name={icons[item.id]}/><span className="t">{sectionName(item.id)}</span>
              {!updateSeen && item.id==='conn'&&<span className="kb-dot kb-dot--update" aria-label="Agent update available" role="img"/>}
            </button>)}
          </Fragment>)}
          </div>
        </nav>
        <div className="kb-main"><div className="view"><div className="pg" key={results ? 'search' : section}><div className="pg-in set-pg">
          {results ? (
            <>
              <h3 className="pg-title">Search</h3>
              <p role="status" className="kb-visually-hidden">
                {results.length === 1 ? '1 setting found' : `${results.length} settings found`}
              </p>
              {results.length === 0 ? (
                <p className="kb-muted">No settings match “{query.trim()}”.</p>
              ) : groupsOf(results.map((r) => ({ ...r, group: SECTION_LABEL[r.section] }))).map((g) => (
                <section key={g.title} className="set-g" aria-label={g.title}>
                  <h4 className="set-grp">{g.title==="Agent"?"Agents":g.title}</h4>
                  {g.rows.map(({ id }) => {
                    const row = ROWS.find((r) => r.id === id);
                    return row && <Row key={id} row={row} />;
                  })}
                </section>
              ))}
            </>
          ) : (
            <>
              <header className="set-head"><h1 className="pg-title">{sectionName(section)}</h1>
              {section==='conn'&&<p>The agents that answer, the providers their models come from, and which of those the message field lists.</p>}
              {section==='look'&&<p>Applies right away. Try it: the whole app is the preview.</p>}
              {section==='skills'&&<p>What agents can use: connections to apps (MCP) and skills. Each chat still asks before a tool acts.</p>}
              {section==='local'&&<p>What runs on this computer, without sending anything.</p>}
              {section==='models'&&<p>Which model does which job. Chats choose in the message field. These are the defaults.</p>}
              {section==='wiki'&&<p>What goes into the wiki on its own, and how it keeps itself tidy.</p>}
              {section==='rec'&&<p>Microphone, computer sound and how speech becomes text.</p>}
              {section==='storage'&&<p>Your library is a folder of plain Markdown. It stays yours.</p>}
              {section==='lang'&&<p>What SKAZ speaks, what agents answer in, and what it listens for.</p>}
              {section==='privacy'&&<p>What leaves this computer, where it goes and when.</p>}
              {section==='window'&&<p>How SKAZ sits on your desktop. Frame and reading rows apply right away.</p>}
              {section === 'me' && graph && <p className="kb-settings__intro">
                What SKAZ knows about you and how to work with you: what you told it, and what it noticed. You see why each entry is there.
              </p>}
              </header><SectionBody section={section} />
            </>
          )}
        </div></div></div></div>
      </div>
    </section></PaperControls.Provider>
  );
}

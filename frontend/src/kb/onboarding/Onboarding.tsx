import { useEffect, useId, useRef, useState } from 'react';
import { isElement } from '../../lib/isDom';
import type { ReactNode } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { Button, Icon, Modal, PathText } from '../ui';
import { EXIT, SPRING_LARGE } from '../ui/motion';
import { useAgents, useLibrary, useServices, useSettings } from '../state/context';
import type { KbAgents, KbKeys, KbSpeechSettings } from '../../api/kb/types.gen';
import { NewCardsRow } from '../study/StudySettingsRow';
import { DefaultAgentRow, WikiLanguageRow, WikiSwitchRow } from '../settings/LiveRows';
import { ObsidianRow } from '../document/fileActions';
import { AgentCards } from '../settings/AgentCard';
import { AsrRow, KeyRow, LocalWhisperRow, SonioxConsentRow, SpeechLanguagesRow, TranslationRow } from '../settings/LiveRows';
import { LibraryPlace, useLibraryChoice } from './LibraryStep';
import { StepArt } from './StepArt';
import type { SummaryTone } from './StepArt';

export const STEPS = ['lang', 'agent', 'library', 'speech', 'summary'] as const;
export type Step = (typeof STEPS)[number];
const SHORT: ReadonlyArray<Step> = ['agent', 'summary'];
const LABELS: Record<Step, string> = {
  lang: 'Ask', agent: 'Who answers', library: 'Your sources', speech: 'Listen & remember', summary: 'Ready',
};
const TIPS: Record<Step, string> = {
  lang: 'Type @ to give the agent a paper, a wiki page or a deck. Open the source numbers to check an answer.',
  agent: 'Choose the agent, model and effort below the message field. You can switch in any chat.',
  library: 'Drop papers, books, links or recordings. SKAZ reads them into a wiki of plain .md files.',
  speech: 'Cards come from what you read. Start with a few new cards each day.',
  summary: 'Everything here can be changed later in Settings.',
};

function Heading({ id, children }: { id: string; children: ReactNode }) {
  return <h2 id={id} className="kb-ob__title">{children}</h2>;
}

export interface StatusLine {
  label: string;
  tone: SummaryTone;
  text: string;
}

type SummaryLibrary = { state: string; root: string | null } | null;
type SummarySpeech = { settings: KbSpeechSettings | null; keys: KbKeys | null };

function buildSummaryLines(
  library: SummaryLibrary,
  agents: KbAgents | null,
  speech: SummarySpeech = { settings: null, keys: null },
): [StatusLine, StatusLine, StatusLine] {
  const lib: StatusLine = library?.state === 'ready'
    ? { label: 'Library', tone: 'ok', text: library.root ?? 'Connected' }
    : library?.state === 'unavailable'
      ? { label: 'Library', tone: 'err', text: 'Folder unavailable — see Settings → Storage' }
      : { label: 'Library', tone: 'warn', text: 'Not connected — choose a place in Settings → Storage' };
  const ready = agents?.agents.filter((a) => a.state === 'ready') ?? [];
  const chosen = agents?.agents.find((a) => a.id === agents.default);
  const agent: StatusLine = !agents
    ? { label: 'Chat and wiki', tone: 'warn', text: 'Agents couldn’t be checked — see Settings → Accounts & keys' }
    : chosen?.state === 'ready'
      ? { label: 'Chat and wiki', tone: 'ok', text: `${chosen.name}${chosen.version ? ` ${chosen.version}` : ''}` }
      : ready.length
        ? { label: 'Chat and wiki', tone: 'ok', text: ready.map((a) => a.name).join(', ') }
        : { label: 'Chat and wiki', tone: 'warn', text: 'No agent is connected — chat and wiki wait for one' };
  const sp = speech.settings;
  const soniox = speech.keys?.providers.find((p) => p.id === 'soniox');
  const rec: StatusLine = !sp
    ? { label: 'Speech recognition', tone: 'warn', text: 'Not checked' }
    : sp.provider === 'soniox'
      ? !(soniox?.configured && soniox.valid !== false)
        ? { label: 'Speech recognition', tone: 'warn', text: 'Soniox — no working key yet' }
        // Without the consent nothing is sent, so recordings can't start: not "ready" (QA A12).
        : !sp.cloud_consent
          ? { label: 'Speech recognition', tone: 'warn', text: 'Soniox — sending audio isn’t allowed yet' }
          : { label: 'Speech recognition', tone: 'ok', text: 'Soniox' }
      : sp.local_model.state === 'ready'
        ? { label: 'Speech recognition', tone: 'ok', text: 'On this computer' }
        : { label: 'Speech recognition', tone: 'warn', text: 'On this computer — the model isn’t downloaded yet' };
  return [rec, agent, lib];
}

/** Honest first-launch summary: only what real answers say is ready gets a check. */
export function summaryLines(library: SummaryLibrary, agents: KbAgents | null = null, speech?: SummarySpeech): Array<StatusLine> {
  return buildSummaryLines(library, agents, speech);
}

export function Onboarding({ open, onFinish }: { open: boolean; onFinish: () => void }) {
  const stepView = useRef<HTMLDivElement>(null);
  const [path, setPath] = useState<'welcome' | 'tour' | 'short'>('welcome');
  const [index, setIndex] = useState(0);
  useEffect(() => { stepView.current?.focus({ preventScroll: true }); }, [path, index]);
  const steps: ReadonlyArray<Step> = path === 'short' ? SHORT : STEPS;
  const step = steps[index] ?? 'summary';
  const start = (route: 'tour' | 'short') => { setIndex(0); setPath(route); };
  const library = useLibrary((s) => s.library);
  const choice = useLibraryChoice();
  const titleId = useId();
  const agents = useAgents((s) => s.agents);
  const speechSettings = useSettings((s) => s.speech.value);
  const keys = useSettings((s) => s.keys.value);
  const { settings } = useServices();
  useEffect(() => {
    if (!open) {
      return;
    }
    void settings.getState().loadSpeech();
    void settings.getState().loadWiki();
    void settings.getState().loadKeys();
  }, [open, settings]);

  const next = () => setIndex((i) => Math.min(steps.length - 1, i + 1));
  const back = () => {
    if (index === 0) { setPath('welcome'); }
    else { setIndex(index - 1); }
  };
  const lines = buildSummaryLines(library, agents, { settings: speechSettings, keys });
  const [recordingLine, agentLine, libraryLine] = lines;
  const tones: [SummaryTone, SummaryTone, SummaryTone] = [recordingLine.tone, agentLine.tone, libraryLine.tone];
  const libReady = library?.state === 'ready';

  const primary = async () => {
    if (step === 'summary') { onFinish(); return; }
    if (step === 'library' && !libReady) {
      if (await choice.connect()) {
        next();
      }
      return;
    }
    next();
  };
  const primaryLabel = step === 'summary' ? 'Open SKAZ' : step === 'library' && !libReady ? 'Create library' : 'Next';

  return (
    <Modal open={open} onClose={onFinish} title="Welcome to SKAZ" bare scrim="strong" dismissOnScrim={false}
      dismissOnEscape={!choice.busy} className="kb-ob kb-ob--tour" testId="onboarding" pane="onboarding">
      {path === 'welcome' ? (
        <div className="kb-ob__welcome">
          <div className="empty__art p50" data-perch="auto" data-size="15" data-cell="5" aria-hidden="true" />
          <h1>Welcome to SKAZ</h1>
          <p>A study notebook that reads your sources with you. A short tour sets it up as you go — about two minutes.</p>
          <div>
            <Button variant="fill" onClick={() => start('tour')}>Show me how</Button>
            <Button variant="outline" onClick={() => start('short')}>Skip — just sign in</Button>
          </div>
        </div>
      ) : (
      <div ref={stepView} tabIndex={-1} className="kb-ob__tour" onKeyDown={(event) => {
        if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || choice.busy ||
          isElement(event.target) && event.target.closest('input, textarea, select, [role="radio"], [contenteditable="true"]')) { return; }
        if (event.key === 'ArrowLeft') { event.preventDefault(); back(); }
        if (event.key === 'ArrowRight') { event.preventDefault(); next(); }
      }}>
      <header>
        <strong>SKAZ</strong>
        <ol className="kb-ob__steps" aria-label="Setup steps">
          {steps.map((s, i) => (
            <li key={s} className={`kb-ob__step${i === index ? ' is-current' : i < index ? ' is-done' : ''}`}
              aria-current={i === index ? 'step' : undefined} data-step={s}>
              <button type="button" disabled={choice.busy} onClick={() => setIndex(i)}>
                <span className="kb-ob__num" aria-hidden="true">{i + 1}</span>
                {path === 'short' && s === 'agent' ? 'Sign in' : LABELS[s]}
              </button>
            </li>
          ))}
        </ol>
        {path === 'tour'
          ? <Button size="sm" variant="quiet" onClick={onFinish}>Skip the tour</Button>
          : <Button size="sm" variant="quiet" onClick={() => start('tour')}>Take the tour</Button>}
      </header>
      <div className="kb-ob__body" role="group" aria-labelledby={titleId} data-step={step}>
        <AnimatePresence mode="popLayout" initial={false}>
          <m.div key={step} className="kb-ob__pane"
            initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0, transition: SPRING_LARGE }}
            exit={{ opacity: 0, transition: EXIT }}>
            <div className="kb-ob__demo">
              <StepArt step={step} tones={tones} />
              <p>{TIPS[step]}</p>
            </div>
            <div className="kb-ob__setup">
            {step === 'lang' && (
              <>
                <Heading id={titleId}>Which languages do you hear?</Heading>
                <p className="kb-ob__lead">A hint for speech recognition. You can change it in Settings.</p>
                <SpeechLanguagesRow labelledBy={titleId} />
                <div className="kb-srow">
                  <div className="kb-srow__text">Wiki language</div>
                  <div className="kb-srow__control"><WikiLanguageRow /></div>
                </div>
                <div className="kb-srow">
                  <div className="kb-srow__text"><div className="kb-srow__label">Default translation</div></div>
                  <div className="kb-srow__control"><TranslationRow optionPrefix="into " /></div>
                </div>
              </>
            )}
            {step === 'agent' && (
              <>
                <Heading id={titleId}>Choose an agent</Heading>
                <p className="kb-ob__lead">
                  The agent answers in chat and builds the wiki. It works through your own account; you can change it in Settings.
                </p>
                <AgentCards />
                {agents && <div className="kb-srow">
                  <div className="kb-srow__text">Who answers</div>
                  <div className="kb-srow__control"><DefaultAgentRow label="Who answers" /></div>
                </div>}
                <div className="kb-srow">
                  <div className="kb-srow__text">OpenRouter key</div>
                  <div className="kb-srow__control"><KeyRow provider="openrouter" /></div>
                </div>
                <p className="kb-ob__small">Without an agent, recording and materials work; chat and wiki wait for one.</p>
              </>
            )}
            {step === 'speech' && (
              <>
                <Heading id={titleId}>How should speech be recognised?</Heading>
                <p className="kb-ob__lead">Soniox: live recording with translation, needs a key, audio goes to Soniox. On this computer: no internet, slower, no live translation.</p>
                <div className="kb-srow">
                  <div className="kb-srow__text">New cards a day</div>
                  <div className="kb-srow__control"><NewCardsRow label="New cards a day" /></div>
                </div>
                <div className="kb-srow">
                  <div className="kb-srow__text"><div className="kb-srow__label">Service</div></div>
                  <div className="kb-srow__control"><AsrRow label="Service" /></div>
                </div>
                {speechSettings?.provider === 'local_whisper' ? (
                  <div className="kb-srow">
                    <div className="kb-srow__text"><div className="kb-srow__label">Speech model</div></div>
                    <div className="kb-srow__control"><LocalWhisperRow offerDownload /></div>
                  </div>
                ) : (
                  <>
                    <div className="kb-srow">
                      <div className="kb-srow__text"><div className="kb-srow__label">Soniox key</div></div>
                      <div className="kb-srow__control"><KeyRow provider="soniox" /></div>
                    </div>
                    {/* The consent is asked here, with what goes where (QA A12); choosing Soniox never gives it. */}
                    <div className="kb-srow">
                      <div className="kb-srow__text"><div className="kb-srow__label">Send audio to Soniox</div></div>
                      <div className="kb-srow__control"><SonioxConsentRow label="Send audio to Soniox" /></div>
                    </div>
                  </>
                )}
              </>
            )}
            {step === 'library' && (
              <>
                <Heading id={titleId}>Where should the library live?</Heading>
                <p className="kb-ob__lead">Materials and wiki are plain .md files. The folder can be opened in Obsidian.</p>
                <LibraryPlace base={choice.base} setBase={choice.setBase} error={choice.error} />
                {libReady && <div className="kb-srow">
                  <div className="kb-srow__text">Open it in Obsidian too</div>
                  <div className="kb-srow__control"><ObsidianRow /></div>
                </div>}
                <div className="kb-srow">
                  <div className="kb-srow__text">New files go into the wiki</div>
                  <div className="kb-srow__control">
                    <WikiSwitchRow field="auto_add_files_links" label="New files go into the wiki" />
                  </div>
                </div>
              </>
            )}
            {step === 'summary' && (
              <>
                <Heading id={titleId}>Ready to start</Heading>
                <ul className="kb-ob__summary">
                  {lines.map((line) => (
                    <li key={line.label} className="kb-srow" data-tone={line.tone}>
                      <div className="kb-srow__text"><div className="kb-srow__label">{line.label}</div></div>
                      <div className="kb-srow__control">
                        <span className={`kb-status kb-status--${line.tone}`}>
                          <Icon name={line.tone === 'ok' ? 'check' : line.tone === 'err' ? 'error' : 'warning'} size={13} />
                          {line.label === 'Library' && line.tone === 'ok' ? <PathText path={line.text} /> : line.text}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
                <p className="kb-ob__small">What isn’t connected can be set up later in Settings.</p>
              </>
            )}
            </div>
          </m.div>
        </AnimatePresence>
      </div>
      <footer className="kb-ob__foot">
        <Button variant="quiet" disabled={choice.busy} onClick={back}>Back</Button>
        <span className="kb-ob__spacer" />
        <small>← → move · Esc skips the tour</small>
        <span className="kb-ob__spacer" />
        {step !== 'lang' && step !== 'summary' && <Button variant="quiet" disabled={choice.busy} onClick={next}>Skip</Button>}
        <Button variant="fill" busy={choice.busy} onClick={() => void primary()}>{primaryLabel}</Button>
      </footer>
      </div>)}
    </Modal>
  );
}

/** "Library isn't connected" → the library step of first launch, on its own. */
export function LibrarySetupModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const choice = useLibraryChoice();
  const library = useLibrary((s) => s.library);
  const titleId = useId();
  const ready = library?.state === 'ready';
  return (
    <Modal open={open} onClose={onClose} title="Library" bare className="kb-ob kb-ob--single" testId="library-setup" pane="library-setup">
      <div className="kb-ob__body" role="group" aria-labelledby={titleId}>
        <StepArt step="library" />
        <h2 id={titleId} className="kb-ob__title">Where should the library live?</h2>
        <p className="kb-ob__lead">Materials and wiki are plain .md files. The folder can be opened in Obsidian.</p>
        {ready && (
          <p className="kb-ob__small">A new place starts a new, empty library. The current one stays where it is.</p>
        )}
        <LibraryPlace base={choice.base} setBase={choice.setBase} error={choice.error} allowChange />
      </div>
      <footer className="kb-ob__foot">
        <Button onClick={onClose}>Cancel</Button>
        <span className="kb-ob__spacer" />
        <Button variant="fill" busy={choice.busy} disabled={ready && !choice.base}
          onClick={() => { void (async () => { if (await choice.connect()) { onClose(); } })(); }}>
          {ready ? 'Use this place' : 'Create library'}
        </Button>
      </footer>
    </Modal>
  );
}

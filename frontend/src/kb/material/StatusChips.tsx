import type { KbJob, KbMaterial, KbMaterialWiki } from '../../api/kb/types.gen';
import { useEffect, useState } from 'react';
import { errorText } from '../api/client';
import { HERMES_FALLBACK_POLICY_UNAVAILABLE, HERMES_POLICY_UNAVAILABLE_TEXT } from '../api/hermesPolicy';
import { Button, Icon } from '../ui';
import type { IconName } from '../ui';
import { plural } from '../document/text';
import { useServices, useUi } from '../state/context';
import { isWithoutSpeech, NO_SPEECH_REASON } from './NoSpeech';
import { StippleStrip } from '../fx/stipple';
import { enginePauseText } from './enginePause';
import { PartialWikiResult } from './PartialWikiResult';

export const CONTEXT_LIMIT = 'CONTEXT_LIMIT';

const STEP_LABEL = new Map([
  ['reading', 'Reading the material'],
  ['checking_recognition', 'Checking recognition'],
  ['writing_notes', 'Writing notes'],
  ['concepts', 'Updating concepts'],
  ['saving', 'Saving to the wiki'],
]);

/** Steps whose backend label carries live progress ("part 3 of 4 · 14 sections", C1-f). */
const LIVE_STEPS = new Set(['writing_notes', 'concepts']);

/** What a running job is doing now, in words; unknown steps fall back to the job's own label. */
export function stepLabel(job: KbJob): string {
  if (job.step && LIVE_STEPS.has(job.step) && job.label) {
    return job.label;
  }
  const known = job.step ? STEP_LABEL.get(job.step) : undefined;
  if (known) {
    return known;
  }
  return job.label || 'Processing';
}

/** "3:20" since `startedAt`, ticking every second; null without a start time. */
function useElapsed(startedAt: string | null | undefined): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt) {
      return undefined;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  if (!startedAt) {
    return null;
  }
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** The running step with live progress and the time it has taken so far (C1-f): a sign of life. */
function RunningPill({ job }: { job: KbJob }) {
  const elapsed = useElapsed(job.step_started_at);
  return <Pill tone="run">{elapsed ? `${stepLabel(job)} · ${elapsed}` : stepLabel(job)}</Pill>;
}

const SPEECH = new Set<KbMaterial['kind']>(['recording', 'audio', 'video', 'video_link']);
const NO_IMAGE_WIKI_REASON = 'Images are stored without OCR, so there is no text to add.';
/** `KbMaterialWiki.error_code`: the agent can't work until it is fixed in Settings → Accounts & keys. */
const AGENT_UNAVAILABLE = 'AGENT_UNAVAILABLE';

/** The pill of a material whose wiki budget is used up (also explained in the wiki legend). */
export const BUDGET_PAUSED_LABEL = 'Paused · budget reached';

/** A provider pause holds queued work too. Its time is displayed in the user's local timezone. */
function EnginePauseNotice({ job, onChanged }: { job: KbJob; onChanged?: () => void }) {
  const { client } = useServices();
  const [busy, setBusy] = useState<'continue' | 'stop' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pause = job.engine_pause;
  if (!pause) {
    return null;
  }
  const text = enginePauseText(pause);
  // This app-owned explanation is present only when the paused material has no checkpoints.
  const restartAt = job.error?.indexOf('Continue starts this material over.') ?? -1;
  const recovery = restartAt >= 0 ? job.error?.slice(restartAt) : null;
  const act = async (action: 'continue' | 'stop') => {
    setBusy(action);
    setError(null);
    try {
      if (action === 'continue') {
        await client.call('POST /kb/jobs/{job_id}/continue', { path: { job_id: job.id } });
      } else {
        await client.call('POST /kb/jobs/{job_id}/cancel', { path: { job_id: job.id } });
      }
      onChanged?.();
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(null);
    }
  };
  return <>
    <Pill tone="warn" icon="warning" wrap>{text}</Pill>
    {recovery && <span className="kb-muted kb-pipe__why">{recovery}</span>}
    <Button size="sm" variant="outline" icon="play" busy={busy === 'continue'} disabled={busy !== null}
      onClick={() => void act('continue')}>Continue now</Button>
    <Button size="sm" variant="quiet" icon="close" busy={busy === 'stop'} disabled={busy !== null}
      onClick={() => void act('stop')}>Stop</Button>
    {error && <span className="kb-muted kb-pipe__why" role="alert">{error}</span>}
  </>;
}

export function Pill({ tone, icon, children, onClick, label, wrap }: {
  tone: 'done' | 'run' | 'todo' | 'error' | 'warn';
  icon?: IconName;
  children: string;
  onClick?: () => void;
  label?: string;
  /** A sentence (a failure's reason): wraps onto more lines instead of being cut. */
  wrap?: boolean;
}) {
  const body = (
    <>
      {icon ? <Icon name={icon} size={12} /> : null}
      <span>{children}</span>
      {onClick && <Icon name="external" size={11} />}
    </>
  );
  if (onClick) {
    return <button type="button" className={`kb-pst kb-pst--${tone} is-link`} onClick={onClick} aria-label={label}>{body}</button>;
  }
  return <span className={`kb-pst kb-pst--${tone}${wrap ? ' kb-pst--wrap' : ''}`} role="status">{body}</span>;
}

const IMPORTED = new Set<KbMaterial['kind']>(['audio', 'video', 'video_link']);

/** H5: an import that recognises speech can be stopped from here (it used to spin with no way out). */
function StopImport({ materialId }: { materialId: string }) {
  const { client } = useServices();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stop = async () => {
    setBusy(true);
    setError(null);
    try {
      await client.call('POST /kb/imports/{material_id}/cancel', { path: { material_id: materialId } });
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  };
  return <>
    <Button size="sm" variant="quiet" icon="close" busy={busy} onClick={() => void stop()}>Stop</Button>
    {error && <span className="kb-muted kb-pipe__why" role="alert">{error}</span>}
  </>;
}

/** Processing strip (v10, decision 24): what is done, what runs now, links into the wiki. */
export function StatusChips({ material, jobs, onAddToWiki, adding, onJobChanged }: {
  material: KbMaterial;
  jobs: Array<KbJob>;
  onAddToWiki: () => void;
  adding: boolean;
  onJobChanged?: () => void;
}) {
  const openSettings = useUi((s) => s.openSettings);
  const { prefs } = useServices();
  const speech = SPEECH.has(material.kind);
  const first = speech
    ? 'Recognised'
    : material.kind === 'web'
      ? 'Text cleaned'
      : material.kind === 'text'
        ? 'Text saved'
        : material.kind === 'image'
          ? 'Image saved'
          : 'Text extracted';
  const running = jobs.find((j) => j.state === 'running');
  const quota = jobs.find((j) => (j.state === 'queued' || j.state === 'paused') && j.engine_pause);
  // Package-1 backends have no `wiki`: then nothing is claimed about the wiki.
  const wiki = material.wiki as KbMaterialWiki | undefined;
  // A historical failure must not reappear after starting a newer run. The material points
  // at the latest Wiki job even when an older finished Wiki is still available.
  const currentJob = jobs.find((job) => job.id === wiki?.job_id);
  const limited = currentJob?.state === 'failed' && currentJob.error_code === CONTEXT_LIMIT ? currentJob : null;
  const showLimit = limited !== null || (!currentJob && wiki?.error_code === CONTEXT_LIMIT);
  const limitReason = limited?.error ?? wiki?.error;
  const policyRefusal = currentJob?.state === 'failed' && currentJob.error_code === HERMES_FALLBACK_POLICY_UNAVAILABLE;
  const showPolicyRefusal = policyRefusal || (!currentJob && wiki?.error_code === HERMES_FALLBACK_POLICY_UNAVAILABLE);
  const counts = material.correction_counts;
  const silent = isWithoutSpeech(material);
  const noWikiReason = silent ? NO_SPEECH_REASON : material.kind === 'image' ? NO_IMAGE_WIKI_REASON : null;
  // Any running status in this strip: one indeterminate dot strip in its own row (no percentages
  // exist). It is the only progress indicator: the running pills carry no spinner (FX B2).
  const inProgress = material.status === 'recording' || material.status === 'processing' || !!running
    || wiki?.state === 'processing' || (wiki?.state === 'queued' && !quota);

  return (
    <>
    <div className="kb-pipe" aria-label="Processing">
      {material.status === 'recording' && <Pill tone="run">Recording</Pill>}
      {material.status === 'processing' && <Pill tone="run">{speech ? 'Recognising…' : 'Reading…'}</Pill>}
      {material.status === 'processing' && IMPORTED.has(material.kind) && <StopImport materialId={material.id} />}
      {material.status === 'failed' && <Pill tone="error" icon="warning">{speech ? 'Recognition failed' : 'Couldn’t read'}</Pill>}
      {material.status === 'ready' && (silent ? <Pill tone="warn" icon="warning">No speech recognised</Pill>
        : <Pill tone="done" icon="check">{first}</Pill>)}
      {material.translation && material.translation.fragments.length > 0 && <Pill tone="done" icon="check">Translated</Pill>}
      {speech && counts.applied > 0 && <Pill tone="done" icon="check">{plural(counts.applied, 'correction')}</Pill>}
      {speech && counts.doubtful > 0 && <Pill tone="warn" icon="warning">{`${counts.doubtful} doubtful`}</Pill>}
      {running && <RunningPill job={running} />}
      {!running && wiki?.state === 'processing' && <Pill tone="run">Adding to the wiki</Pill>}
      {!running && wiki?.state === 'queued' && !quota && <Pill tone="run">Queued for the wiki</Pill>}
      {quota && <EnginePauseNotice job={quota} onChanged={onJobChanged} />}
      {wiki?.state === 'in_wiki' && (
        <Pill tone="done" icon="concept" label={`${plural(wiki.concept_count, 'concept')} in wiki — show the wiki`}
          onClick={() => prefs.getState().set({ section: 'wiki', sideOpen: true })}>
          {`${plural(wiki.concept_count, 'concept')} in wiki`}
        </Pill>
      )}
      {wiki?.state === 'not_in_wiki' && material.status === 'ready' && (
        <>
          <Pill tone="todo">Not in wiki</Pill>
          {noWikiReason ? (
            <>
              <Button size="sm" variant="quiet" icon="plus" disabled aria-describedby={`kb-nowiki-${material.id}`}>Add to wiki</Button>
              <span id={`kb-nowiki-${material.id}`} className="kb-muted kb-pipe__why">{noWikiReason}</span>
            </>
          ) : (
            <Button size="sm" variant="quiet" icon="plus" busy={adding} onClick={onAddToWiki}>Add to wiki</Button>
          )}
        </>
      )}
      {wiki?.state === 'paused' && !quota && (
        <>
          {/* C1-d: the material's wiki budget is used up. Finished work is kept and nothing
              unfinished is shown as done; Continue picks up from the checkpoint. */}
          <Pill tone="warn" icon="warning">{BUDGET_PAUSED_LABEL}</Pill>
          {wiki.error && <span className="kb-muted kb-pipe__why">{wiki.error}</span>}
          <Button size="sm" variant="outline" icon="play" busy={adding} onClick={onAddToWiki}>Continue</Button>
        </>
      )}
      {showLimit && (
        <>
          <Pill tone="error" icon="warning" wrap>Wiki stopped: model context limit</Pill>
          {limitReason && <span className="kb-muted kb-pipe__why">{limitReason}</span>}
          {limited?.can_retry && <Button size="sm" variant="quiet" icon="retry" busy={adding} onClick={onAddToWiki}>Try again</Button>}
        </>
      )}
      {showPolicyRefusal && (
        <>
          <Pill tone="error" icon="warning" wrap>Wiki request wasn’t sent</Pill>
          <span className="kb-muted kb-pipe__why">{currentJob?.error ?? wiki?.error ?? HERMES_POLICY_UNAVAILABLE_TEXT}</span>
          <Button size="sm" variant="outline" icon="settings" onClick={() => openSettings('models')}>Choose a Wiki model</Button>
          {currentJob?.can_retry && <Button size="sm" variant="quiet" icon="retry" busy={adding} onClick={onAddToWiki}>Try again</Button>}
        </>
      )}
      {wiki?.state === 'failed' && !showLimit && !showPolicyRefusal && (
        <>
          <Pill tone="error" icon="warning" wrap>{wiki.error ? `Wiki: ${wiki.error}` : 'Couldn’t add to the wiki'}</Pill>
          {/* The agent can't work (signed out, outdated, none connected): the fix is in Settings;
              a retry alone would fail the same way, so it comes second. */}
          {wiki.error_code === AGENT_UNAVAILABLE && (
            <Button size="sm" variant="outline" icon="settings" onClick={() => openSettings('conn')}>Open Accounts &amp; keys</Button>
          )}
          <Button size="sm" variant="quiet" icon="retry" busy={adding} onClick={onAddToWiki}>Try again</Button>
        </>
      )}
      {inProgress && <StippleStrip />}
    </div>
    {!!limited?.partial_wiki?.blocks.length && <PartialWikiResult blocks={limited.partial_wiki.blocks} />}
    </>
  );
}

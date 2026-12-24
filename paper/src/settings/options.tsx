import { useRef, useState } from 'react';
import { Dialog, get, Icon, invalidate, send, toast, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbDecisions, KbKeys, KbKeyStatus, KbSpeechSettings, KbSpeechSettingsUpdate, KbStudySettings, KbWikiSettings, KbWikiSettingsUpdate } from '../types';
import { LANGS } from './paperObjects';
import { languages } from './catalog';
import { Dropdown, Failure, Seg, State, useJob, useProgress } from './controls';
import type { Choice } from './controls';

export const useWiki = () => useData('settings:wiki', () => get<KbWikiSettings>('/kb/settings/wiki'));
export const useAnswers = () => useData('settings:answers', async () => (await get<{output_language:string}>('/kb/paper/language')).output_language);
export const useSpeech = () => useData('settings:speech', () => get<KbSpeechSettings>('/kb/settings/speech'));
export const useCards = () => useData('study:settings', () => get<KbStudySettings>('/kb/study/settings'));
export const useDecisions = () => useData('decisions', () => get<KbDecisions>('/kb/decisions'));
export const useKeys = () => useData('settings:keys', () => get<KbKeys>('/kb/settings/keys'));

export async function saveWiki(change: KbWikiSettingsUpdate) {
  await send('PUT', '/kb/settings/wiki', change);
  invalidate('settings:wiki');
  invalidate('settings:privacy');
}

export async function saveSpeech(change: KbSpeechSettingsUpdate) {
  await send('PUT', '/kb/settings/speech', change);
  invalidate('settings:speech');
  invalidate('settings:privacy');
}

export function InterfaceLanguage({tour}: {tour?: boolean}) {
  const choices = languages.filter(([code]) => (tour ? ['ru','en'] : ['en','ru','de','es','fr','ja','zh']).includes(code))
    .map(([code, name]): Choice => [code, name, code === 'en' ? undefined : 'Translation unavailable', code !== 'en']);
  return <Dropdown label="Interface language" value="en" items={choices} onChange={() => {}}/>;
}

const tourLanguages = LANGS;
export function AnswerLanguage({tour}: {tour?: boolean}) {
  const answers = useAnswers();
  const { busy, run } = useJob();
  return <><Failure {...answers}/><Dropdown label="Answer language" value={answers.data} disabled={busy || answers.loading}
    groups={tour ? [['', [['same','Same as my question'], ...tourLanguages]]] :
      [['Usual', [['same','Same as the question'], ['ru','Русский','Russian'], ['en','English']]],
        ['Other', languages.filter(([code]) => code !== 'ru' && code !== 'en')]]}
    onChange={output_language => run(async () => {
      await send('PUT', '/kb/paper/language', {output_language});
      answers.reload();
    })}/></>;
}

export function WikiLanguage({tour}: {tour?: boolean}) {
  const wiki = useWiki();
  const { busy, run } = useJob();
  return <><Failure {...wiki}/><Dropdown label="Wiki language" value={wiki.data?.wiki_language}
    items={tour ? tourLanguages : languages} disabled={busy || wiki.loading}
    onChange={wiki_language => run(() => saveWiki({wiki_language}))}/></>;
}

export function Cards({tour}: {tour?: boolean}) {
  const cards = useCards();
  const { busy, run } = useJob();
  const value = cards.data?.new_per_day;
  const min = tour ? 5 : 0;
  const max = tour ? 60 : 100;
  function adjust(delta: number) {
    if (value === undefined) {return;}
    run(async () => {
      await send('PATCH', '/kb/study/settings', {new_per_day: delta < 0 ? Math.max(min, value + delta) : Math.min(max, value + delta)});
      invalidate('study');
    });
  }
  return <><Failure {...cards}/><div className="set-step">
    <button type="button" aria-label="Fewer" disabled={busy || cards.loading || value === undefined || value <= min} onClick={() => adjust(-5)}><Icon name="minus"/></button>
    <span className="tnum" id={tour ? 'o50-cards':'set-cards'}>{value ?? '—'}</span>
    <button type="button" aria-label="More" disabled={busy || cards.loading || value === undefined || value >= max} onClick={() => adjust(5)}><Icon name="plus"/></button>
  </div></>;
}

export function Secret({provider}: {provider: 'soniox'|'openrouter'}) {
  const keys = useKeys();
  const status = keys.data?.providers.find(k => k.id === provider);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const { busy, run } = useJob();
  const label = provider === 'soniox' ? 'Soniox API key' : 'OpenRouter key';
  function check() {
    const field = input.current;
    if (!field?.value.trim()) { field?.focus(); return; }
    run(async () => {
      const path = '/kb/settings/keys/' + provider;
      setError('');
      try {
        await send('PUT', path, { key: field.value.trim() });
        field.value = '';
        const result = await send<KbKeyStatus>('POST', path + '/check');
        if (result.valid === true) {setEditing(false);}
        else {setError(result.valid === false ? 'The key was refused.' : 'The service did not verify the key.');}
      } catch {
        // Keep secrets and the provider's raw error out of notifications.
        setError('Could not save or verify the key.');
      } finally {
        invalidate('settings:keys');
        invalidate('decisions');
      }
    });
  }
  if (!status) {return <Failure {...keys}/>;}
  if (status.configured && !editing && !error) {return <>
    <span className="set-key">••••••••</span>
    <State tone={status.valid ? 'ok' : undefined}>{status.valid === null ? 'Saved' : status.valid ? 'Works' : 'Invalid'}</State>
    <button type="button" className="btn ghost sm" onClick={() => setEditing(true)}>Change</button>
  </>;}
  return <><span className="o51-key"><input type="password" autoComplete="off" autoFocus={editing} spellCheck={false} ref={input}
    aria-label={label} disabled={busy} placeholder={provider === 'soniox' ? 'Paste the key' : 'sk-or-…'}
    onKeyDown={e => { if (e.key === 'Enter') {check();} if (e.key === 'Escape') { e.stopPropagation(); setEditing(false); setError(''); } }}/>
    <button type="button" className="btn line sm" title="Save to the system keychain and verify with the provider" disabled={busy} onClick={check}>{busy ? 'Checking' : 'Check'}</button>
  </span>{error && <span role="alert" className="t-meta">{error}</span>}</>;
}

// Legacy OpenAI speech used the same storage flag. Do not carry consent across providers.
function changeService(current: KbSpeechSettings | undefined, provider: 'soniox'|'local_whisper') {
  return saveSpeech(current?.provider === 'openai' ? {provider, cloud_consent:false} : {provider});
}

export function SpeechService({tour}: {tour?: boolean}) {
  const speech = useSpeech();
  const { busy, run } = useJob();
  return <Seg label={tour ? 'Speech' : 'Recognition service'} value={speech.data?.provider} disabled={busy || !speech.data}
    items={[[ 'soniox','Soniox'],['local_whisper','This computer']] as const}
    onChange={provider => run(() => changeService(speech.data,provider))}/>;
}

export const gigabytes = (size: number) => (size / 1e9).toLocaleString('en',{maximumFractionDigits:2}) + ' GB';

function bytes(size: number | null) {
  return size ? ' · ' + gigabytes(size) : '';
}

export function Whisper() {
  const speech = useSpeech();
  const model = speech.data?.local_model;
  const [confirm, setConfirm] = useState(false);
  const { busy, run } = useJob();
  useProgress(model?.state === 'downloading' && !speech.error, () => { if (!speech.loading) {speech.reload();} });
  if (!model) {return <Failure {...speech}/>;}
  const downloaded = model.state === 'ready';
  const downloading = model.state === 'downloading';
  const switchNeeded = !downloaded && speech.data?.provider !== 'local_whisper';
  async function apply() {
    if (downloaded) {
      await send('DELETE','/kb/settings/speech/local-model');
      toast('Speech model removed');
    } else {
      if (switchNeeded) {await changeService(speech.data,'local_whisper');}
      const action = model?.state === 'failed' ? 'retry' : 'download';
      await send('POST','/kb/settings/health/speech-local-model/' + action, undefined, {include_agents:false});
      toast('Downloading speech model');
    }
    speech.reload();
    setConfirm(false);
  }
  return <>
    {downloading && <AnimalLoader size="icon"/>}
    <span className="set-v" title={model.reason ?? undefined}>{model.model}{bytes(model.size_bytes)}{downloading && (' · ' + (model.progress === null ? 'Downloading…' : Math.round(model.progress * 100) + '%'))}</span>
    {!downloading && <button type="button" className={'btn sm ' + (downloaded ? 'ghost' : 'line')} disabled={busy || speech.loading}
      onClick={() => downloaded || switchNeeded ? setConfirm(true) : run(apply)}>
      {!downloaded && <Icon name="download"/>}{downloaded ? 'Remove' : model.state === 'failed' ? 'Try again':'Download'}
    </button>}
    {confirm && <Dialog title={downloaded ? 'Remove Whisper?' : 'Use Whisper on this computer?'} onClose={() => !busy && setConfirm(false)}>
      <p>{downloaded ? 'Remove the speech model from disk. Local recognition will need another download.' :
        'Switch speech recognition to this computer and download Whisper ' + model.model + '.'}</p>
      <div className="dialog__foot"><button type="button" className="btn ghost" onClick={() => setConfirm(false)} disabled={busy}>Cancel</button>
        <button type="button" className={'btn ' + (downloaded ? 'danger':'fill')} disabled={busy} onClick={() => run(apply)}>{downloaded ? 'Remove':'Download'}</button>
      </div>
    </Dialog>}
  </>;
}

export function DecisionDownload() {
  const decisions = useDecisions();
  const model = decisions.data?.local;
  const { busy, run } = useJob();
  const downloading = model?.state === 'downloading';
  useProgress(downloading && !decisions.error, () => { if (!decisions.loading) {decisions.reload();} });
  if (!model) {return <Failure {...decisions}/>;}
  const ready = model.state === 'ready' || model.state === 'running';
  return <>
    {downloading && <AnimalLoader size="icon"/>}
    <span className="set-v t-meta" title={model.message ?? model.model_title}>{ready ? model.model_title : model.state === 'failed' ? 'Failed' :
      downloading ? 'Downloading' + (model.progress === null ? '…' : ' · ' + Math.round(100 * model.progress) + '%') : 'Not downloaded'}
      {bytes(model.total_bytes || model.required_bytes)}</span>
    {!ready && <button type="button" className="btn line sm" disabled={busy || decisions.loading} onClick={() => run(async () => {
      await send('POST','/kb/decisions/local/' + (downloading ? 'cancel' : 'download'));
      invalidate('decisions');
    })}><Icon name={downloading ? 'x' : 'download'}/>{downloading ? 'Cancel' : 'Download'}</button>}
  </>;
}

import { useEffect, useRef, useState } from 'react';
import { api, Dialog, get, go, Icon, invalidate, send, toast, useData } from '../core';
import type { KbJob, KbSearchSettings } from '../types';
import { refreshOnCompletion } from './jobs';
import { languages } from './catalog';
import { Chips, Dropdown, Failure, Sheet, Switch, useJob } from './controls';
import { getDevices, observeMeter, setDevices } from './device';
import { LocalDecisionFiles } from './Decisions';
import { WikiQuality } from './WikiQuality';
import { AnswerLanguage, Cards, CatalogueKey, InterfaceLanguage, saveSpeech, saveWiki, Secret, SpeechService, useSpeech, useWiki, Whisper, WikiLanguage } from './options';

function Recording() {
  const meter = useRef<HTMLSpanElement>(null);
  useEffect(() => meter.current ? observeMeter(meter.current) : undefined,[]);
  const devices = useData('settings:devices', getDevices);
  const inputs = useData('settings:inputs', async () => {
    const choices = await navigator.mediaDevices.enumerateDevices();
    return choices.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
  });
  const speech = useSpeech();
  const { busy, run } = useJob();
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    navigator.mediaDevices?.addEventListener('devicechange', inputs.reload);
    return () => navigator.mediaDevices?.removeEventListener('devicechange', inputs.reload);
  }, [inputs.reload]);
  const options = inputs.data?.map((d,i) => [d.deviceId, d.label || 'Microphone ' + (i + 1)] as const) ?? [];
  const consent = speech.data?.provider === 'openai' ? false : speech.data?.cloud_consent;
  return <>
    <Failure {...devices}/><Failure {...inputs}/><Failure {...speech}/>
    <Sheet tab="rec" controls={{
      'key-soniox': <Secret provider="soniox"/>,
      mic: <><span ref={meter} className="set-lvl" title="Sound level while recording" aria-hidden="true">{Array.from({length:10}, (_,i) => <i key={i}/>)}</span>
        <Dropdown label="Microphone" value={devices.data?.mic} placeholder="Microphone unavailable"
          items={[[ '', 'System default'], ...options]} disabled={!devices.data || busy}
          onChange={mic => run(() => setDevices({mic}))}/></>,
      'system-audio': <Switch label="Computer audio" value={devices.data?.systemAudio} disabled={busy || !api.systemAudioSupported}
        onChange={systemAudio => run(() => setDevices({systemAudio}))}/>,
      'asr-service': <SpeechService/>,
      'soniox-consent': <Switch label="Send audio to Soniox" value={consent} disabled={busy || speech.loading}
        onChange={value => {
          if (value) {setConfirm(true);}
          else {run(async () => {
            await saveSpeech({cloud_consent:false, provider:'local_whisper'});
            toast('Soniox won’t get audio. Recording uses this computer.');
          });}
        }}/>,
      'speech-model': <Whisper/>,
    }}/>
    {confirm && <Dialog title="Send audio to Soniox?" onClose={() => setConfirm(false)}>
      <p>{speech.data?.provider === 'openai' && 'This switches speech recognition from OpenAI to Soniox. '}When Soniox is selected, SKAZ sends the audio of recordings, imported media and dictation to Soniox for recognition.</p>
      <div className="dialog__foot"><button type="button" className="btn ghost" onClick={() => setConfirm(false)}>Cancel</button>
        <button type="button" className="btn fill" disabled={busy} onClick={() => run(async () => {
          await saveSpeech(speech.data?.provider === 'openai' ? {cloud_consent:true,provider:'soniox'} : {cloud_consent:true});
          setConfirm(false);
        })}>Allow</button></div>
    </Dialog>}
  </>;
}

function languageName(code: string) {
  const lang = languages.find(([id]) => id === code);
  return lang?.[2] || lang?.[1] || code;
}

function Language() {
  const speech = useSpeech();
  const { busy, run } = useJob();
  const [format, setFormat] = useState(() => localStorage.getItem('paper.dateFormat') || 'en-GB');
  const disabled = !speech.data || busy || speech.loading;
  return <><Failure {...speech}/><Sheet tab="language" controls={{
    'ui-language': <InterfaceLanguage/>,
    'answer-language': <AnswerLanguage/>,
    'wiki-language': <WikiLanguage/>,
    'date-format': <Dropdown label="Dates and numbers" value={format} items={[[ 'en-GB','12 March 2026 · 1,234.5'],['en-US','March 12, 2026 · 1,234.5'],
      ['ru','12 марта 2026 · 1 234,5'],['iso','2026-03-12 · 1234.5']]} onChange={value => {
        localStorage.setItem('paper.dateFormat', value); setFormat(value);
      }}/>,
    'speech-languages': <Chips placeholder="Add a language" values={speech.data?.languages ?? []} disabled={disabled}
      label={languageName} onChange={values => {
        if (!values.length) {throw new Error('Keep at least one speech language.');}
        const codes = values.map(value => {
          const key = value.toLowerCase();
          return languages.find(lang => lang.some(s => s.toLowerCase() === key))?.[0] ?? key;
        });
        return saveSpeech({languages:[...new Set(codes)]});
      }}/>,
    'translate-default': <Dropdown label="Default translation" value={speech.data?.translate_by_default ? speech.data.translation_language : 'off'}
      groups={[[ '', [['off', 'Off']]], ['Into',languages]]} disabled={disabled}
      onChange={value => run(() => saveSpeech(value === 'off' ? {translate_by_default:false} :
        {translate_by_default:true, translation_language:value}))}/>,
  }}/></>;
}

function Wiki() {
  const wiki = useWiki();
  const { busy, run } = useJob();
  const [legend, setLegend] = useState(false);
  const [quality, setQuality] = useState(false);
  const toggle = (key: 'auto_add_files_links'|'auto_add_text'|'background_connections'|'auto_corrections', label: string) =>
    <Switch label={label} value={wiki.data?.[key]} disabled={busy || wiki.loading} onChange={v => run(() => saveWiki({[key]:v}))}/>;
  return <><Failure {...wiki}/><Sheet tab="wiki" controls={{
    'auto-files': toggle('auto_add_files_links','New files and links to wiki'),
    'auto-text': toggle('auto_add_text','Pasted text to wiki'),
    'auto-fix': toggle('auto_corrections','Fix recognition automatically'),
    'bg-links': toggle('background_connections','Find connections in the background'),
    'links-now': <button type="button" className="btn line sm" disabled={busy} onClick={() => run(async () => {
      const job = await send<KbJob>('POST','/kb/wiki/connections/find');
      void refreshOnCompletion(job);
      toast('Looking for connections', 'ok');
    })}><Icon name="route"/>Run now</button>,
    'wiki-quality': <button type="button" className="btn line sm" onClick={() => setQuality(true)}>Open</button>,
    'study-new': <Cards/>,
    'wiki-terms': <button type="button" className="btn line sm" onClick={() => setLegend(true)}>Open the legend</button>,
  }}/>
  {quality && <WikiQuality close={() => setQuality(false)}/>}
  {legend && <Dialog title="Wiki terms" onClose={() => setLegend(false)}>
    <p><b>Strong</b> · Supported by the sources.</p><p><b>Open</b> · A question to investigate.</p>
    <p><b>Disputed</b> · Sources disagree.</p><p><b>Fix</b> · A correction to review.</p>
    <p><b>Agent</b> · Written by an agent.</p>
    <div className="dialog__foot"><button type="button" className="btn fill" onClick={() => setLegend(false)}>Close</button></div>
  </Dialog>}</>;
}

async function saveSearch(change: KbSearchSettings) {
  await send('PUT','/kb/settings/search', change);
  invalidate('settings:search');
}

function Search() {
  const data = useData('settings:search', () => get<KbSearchSettings>('/kb/settings/search'));
  const { busy, run } = useJob();
  const disabled = busy || data.loading || !data.data;
  const sites = (key: 'never'|'only'|'prefer') => <Chips placeholder="Add a site" values={data.data?.[key] ?? []}
    disabled={disabled || (key !== 'never' && !data.data?.beta)}
    onChange={values => saveSearch(key === 'only' ? {only:values, only_on:!!values.length} : {[key]:values})}/>;
  return <><Failure {...data}/><Sheet tab="search" paused={!data.data?.beta} controls={{
    'search-beta': <Switch label="Beta search features" value={data.data?.beta} disabled={disabled} onChange={beta => run(() => saveSearch({beta}))}/>,
    'search-never': sites('never'),
    'search-only': <>{!data.data?.only?.length && <span className="set-v t-meta">Any site</span>}{sites('only')}</>,
    'search-prefer': sites('prefer'),
  }}/><Sheet tab="search" controls={{ 'openalex-key': <CatalogueKey/> }}/></>;
}

export default function Work({tab}: {tab: 'conn'|'rec'|'wiki'|'language'|'search'}) {
  switch (tab) {
    case 'rec': return <Recording/>;
    case 'wiki': return <Wiki/>;
    case 'language': return <Language/>;
    case 'search': return <Search/>;
    case 'conn': return <Sheet tab="conn" controls={{
      'prov-ollama': <button type="button" className="btn ghost sm" onClick={() => go('settings',{tab:'ai', row:'pv-ollama'})}>Models</button>,
      'local-whisper': <Whisper/>,
      'local-decisions': <LocalDecisionFiles/>,
    }}/>;
  }
}

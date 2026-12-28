import { useEffect, useRef, useState } from 'react';
import { AnimalsOptions } from '../composer/Animals';
import { api, desktop, Dialog, get, Icon, send, setLook, toast, useData, useLook } from '../core';
import type { KbAbout, KbExportTarget, KbJob, KbLibrary, KbPrivacy, UpdateState } from '../types';
import { refreshOnCompletion } from './jobs';
import { cssVars, Failure, FolderPath, Seg, Sheet, State, Switch, useJob } from './controls';

import { openAnother } from '../shell/switching';
import { openVault } from './vault';
import { halftone } from './halftone';
import { BASES, ACCENTS } from './paperObjects';
import WorkLog from './WorkLog';

function Appearance() {
  const look = useLook();
  return <Sheet tab="look" controls={{
    'pv-icons': <Seg label="Model icons" items={[[ 'colour', 'Colour' ], ['accent', 'Accent'], ['ink', 'Plain']]}
      value={look.provIcons} onChange={provIcons => setLook({provIcons})}/>,
    theme: <Seg label="Theme" items={[[ 'system', 'System' ], ['light', 'Light'], ['dark', 'Dark']] as const}
      value={look.systemTheme ? 'system' : look.theme}
      onChange={theme => setLook(theme === 'system' ? {systemTheme: true} : {theme})}/>,
    base: <div className="set-sw" role="radiogroup" aria-label="Base">{BASES.map(([base, label, a, b]) =>
      <button type="button" key={base} role="radio" aria-checked={look.base === base} onClick={() => setLook({base})}
        style={cssVars({'--a':a,'--b':b})}><span className="set-sw__c"/><small>{label}</small></button>)}</div>,
    accent: <div className="set-sw set-sw--ac" role="radiogroup" aria-label="Accent">{ACCENTS.map(([accent, label, color]) =>
      <button type="button" key={accent} role="radio" aria-checked={look.accent === accent} onClick={() => setLook({accent})}
        style={cssVars({'--c':color})}><span className="set-sw__c"/><small>{label}</small></button>)}</div>,
    'zoo-on': <AnimalsOptions row="zoo-on"/>,
    zoo: <AnimalsOptions row="zoo"/>,
    'zoo-size': <AnimalsOptions row="zoo-size"/>,
    'zoo-scene': <AnimalsOptions row="zoo-scene"/>,
    'zoo-count': <AnimalsOptions row="zoo-count"/>,
    'text-size': <Seg label="Text size" value={look.size} items={[[ 's', 'Small'], ['m', 'Medium'], ['l', 'Large']]} onChange={size => setLook({size})}/>,
    density: <Seg label="Density" value={look.density} items={[[ 'compact', 'Compact'], ['comfortable', 'Comfortable'], ['spacious', 'Spacious']]} onChange={density => setLook({density})}/>,
    motion: <Seg label="Motion" value={look.motionChoice} items={[[ 'full', 'Full'], ['calm', 'Calm'], ['off', 'Off']] as const} onChange={motion => setLook({motion})}/>,
    sounds: <Seg label="Sounds" value={look.sounds} items={[[ 'off', 'Off'], ['subtle', 'Subtle']]} onChange={sounds => setLook({sounds})}/>,
  }}/>;
}

function WindowSettings() {
  const look = useLook();
  const options = useData('settings:window', async () => {
    const [prefs, quit] = await Promise.all([desktop.preferences(), api.getCloseQuits?.()]);
    return {...prefs, quit};
  });
  const { busy, run } = useJob();
  function change(key: 'quit' | 'atLogin' | 'onTop', value: boolean) {
    run(async () => {
      const result = key === 'quit' ? await api.setCloseQuits?.(value) : await desktop.setPreference(key, value);
      options.reload();
      if (result !== value) {throw new Error('SKAZ could not apply this preference.');}
    });
  }
  return <><Failure {...options}/><Sheet tab="window" controls={{
    glass: <Switch label="See-through frame" value={look.glass} onChange={glass => setLook({glass})}/>,
    'glass-field': <Switch label="Glass message field" value={look.glassField} onChange={glassField => setLook({glassField})}/>,
    measure: <Seg label="Line length" value={look.measure} items={[[ 'narrow', 'Narrow'], ['medium', 'Medium'], ['wide', 'Wide']]} onChange={measure => setLook({measure})}/>,
    'win-close': <Seg label="When you close the window" value={options.data?.quit ? 'quit' : 'tray'} disabled={busy || options.data?.quit === undefined}
      items={[[ 'tray', 'Keep in the tray'], ['quit', 'Quit']]} onChange={v => change('quit', v === 'quit')}/>,
    'win-restore': <Switch label="Reopen last tabs" value={look.restore} onChange={restore => setLook({restore})}/>,
    'win-top': <Switch label="Small window on top while recording" value={options.data?.onTop} disabled={busy} onChange={v => change('onTop', v)}/>,
    'win-login': <Switch label="Open at login" value={options.data?.atLogin} disabled={busy} onChange={v => change('atLogin', v)}/>,
  }}/></>;
}

type Confirmation = { title: string; detail: string; action: string; apply: () => Promise<void> };

function Storage() {
  const library = useData('library', () => get<KbLibrary>('/kb/library'));
  const [dialog, setDialog] = useState<Confirmation>();
  const { busy, run } = useJob();
  async function change() {
    const path = await api.chooseStorageRoot?.();
    if (!path) {return;}
    setDialog({ title: 'Change library folder?', detail: 'Open or create the library in ' + path + '. Files in your existing library stay where they are.',
      action: 'Change', apply: async () => { void openAnother(path); }});
  }
  async function obsidian() {
    if (!await openVault()) {setDialog({ title:'Restart Obsidian?', detail:'Obsidian needs to close so SKAZ can add your library as a vault. Save any changes before continuing.',
      action:'Restart', apply: async () => { await openVault(true); } });}
  }
  async function exportFiles() {
    const path = await api.chooseExportFolder?.();
    if (!path) {return;}
    const target = await get<KbExportTarget>('/kb/export/target',{path});
    if (target.reason) {throw new Error(target.reason);}
    const apply = async () => {
      const job = await send<KbJob>('POST','/kb/export',{path, overwrite: target.non_empty});
      void refreshOnCompletion(job);
      toast('Markdown export started', 'ok');
    };
    if (target.non_empty) {setDialog({title:'Export into this folder?', detail: path + ' already contains ' + target.entries + ' items. Existing files with matching names may be overwritten.', action:'Export', apply});}
    else {await apply();}
  }
  return <>
    <Failure {...library}/>
    <Sheet tab="storage" controls={{
      'lib-folder': <><FolderPath path={library.data?.root ?? ''}/>
        <button type="button" className="btn ghost sm" disabled={busy || !api.chooseStorageRoot} onClick={() => run(change)}>Change</button></>,
      obsidian: <button type="button" className="btn line sm" disabled={busy || !api.openInObsidian} onClick={() => run(obsidian)}><Icon name="square-arrow-out-up-right"/>Open</button>,
      export: <button type="button" className="btn line sm" disabled={busy || !api.chooseExportFolder} onClick={() => run(exportFiles)}><Icon name="download"/>Export…</button>,
    }}/>
    {dialog && <Dialog title={dialog.title} onClose={() => !busy && setDialog(undefined)}>
      <p style={{overflowWrap:'anywhere'}}>{dialog.detail}</p><div className="dialog__foot">
        <button type="button" className="btn ghost" disabled={busy} onClick={() => setDialog(undefined)}>Cancel</button>
        <button type="button" className="btn fill" disabled={busy} onClick={() => run(async () => { await dialog.apply(); setDialog(undefined); })}>{dialog.action}</button>
      </div>
    </Dialog>}
  </>;
}

// Keep one row per task. Two tasks can send different data through the very same agent.
function privacyRows({flows}: KbPrivacy) {
  return flows.flatMap(flow => {
    const {where, what, when, enabled} = flow;
    if (!enabled && where.startsWith('OpenAI (cloud')) {return [];}
    const local = /^This (Mac|computer)/i.test(where);
    const id = local ? 'p-local' : where.startsWith('Soniox') ? 'p-soniox'
      : where.startsWith('OpenRouter') ? 'p-openrouter' : where.startsWith('The website') ? 'p-web' : 'p-agent';
    const kept = !enabled ? 'Off' : local ? 'On this computer'
      : id === 'p-web' ? 'Per the website' : 'Per the provider';
    return [{id, where, what, when, kept}];
  });
}

function Privacy() {
  const privacy = useData('settings:privacy', () => get<KbPrivacy>('/kb/settings/privacy'));
  const { run } = useJob();
  return <>
    <Failure {...privacy}/>
    <section className="set-g"><h3 className="set-grp">Where data goes</h3>
      <div className="tbl-wrap set-flow"><table className="tbl" style={{width:'100%',tableLayout:'fixed',overflowWrap:'anywhere'}}>
        <colgroup><col style={{width:'28.5%'}}/><col style={{width:'31%'}}/><col style={{width:'23%'}}/><col/></colgroup>
        <thead><tr><th>Goes to</th><th>What</th><th>When</th><th>Kept</th></tr></thead>
        <tbody>{privacy.data && privacyRows(privacy.data).map(({id, where, what, when, kept}) =>
          <tr key={JSON.stringify([where,what,when])} data-row={id}>
            <td><span className="set-dest" style={{whiteSpace:'normal'}} data-local={id === 'p-local'}><i/><b>{where}</b></span></td>
            <td>{what}</td><td className="t-meta">{when}</td><td className="t-meta">{kept}</td>
          </tr>)}
        </tbody>
      </table></div>
    </section>
    <Sheet tab="privacy" controls={{'p-sessions': null, log: <button type="button" className="btn ghost sm" disabled={!api.openLogsFolder}
      onClick={() => run(async () => { if (!await api.openLogsFolder?.()) {throw new Error('Unable to open the activity log.');} })}>Open log</button>}}/>
    <WorkLog/>
  </>;
}

function About() {
  const art = useRef<HTMLDivElement>(null);
  const look = useLook();
  useEffect(() => art.current ? halftone(art.current) : undefined, [look.theme, look.accent, look.base]);
  const about = useData('settings:about', () => get<KbAbout>('/kb/settings/about'));
  const [update, setUpdate] = useState<UpdateState>();
  const { busy, run } = useJob();
  useEffect(() => {
    void api.updateState?.().then(setUpdate).catch(() => undefined);
    return api.onUpdateState?.(setUpdate);
  }, []);
  const message = update?.disabledReason || update?.error || (update?.available ? update.available.version + ' available'
    : update?.phase === 'up_to_date' ? 'Up to date' : update?.phase.replaceAll('_',' '));
  return <>
    <Failure {...about}/>
    <Sheet tab="about" controls={{
      version: <span className="set-v tnum">{update?.current || about.data?.version}</span>,
      updates: <>{message && <State tone={update?.phase === 'up_to_date' ? 'ok' : undefined}>{message}</State>}
        <button type="button" className="btn line sm" disabled={busy || !api.checkForUpdates || update?.phase === 'checking' || update?.phase === 'off'}
          onClick={() => run(async () => setUpdate(await api.checkForUpdates?.()))}>Check now</button></>,
      github: <button type="button" className="btn ghost sm" onClick={() => run(() => desktop.openProject())}><Icon name="external-link"/>all0b0y/skaz</button>,
    }}/>
    <div className="set-about"><div ref={art} style={{position:'relative'}} className="set-about__art" data-fx="halftone" aria-hidden="true"/>
      <p>SKAZ keeps your sources, your wiki and your cards in one folder of plain files. Agents read them. See Privacy for where your data goes.</p>
    </div>
  </>;
}

export default function Desktop({tab}: {tab: 'look'|'window'|'about'|'storage'|'privacy'}) {
  switch (tab) {
    case 'look': return <Appearance/>;
    case 'window': return <WindowSettings/>;
    case 'storage': return <Storage/>;
    case 'privacy': return <Privacy/>;
    case 'about': return <About/>;
  }
}

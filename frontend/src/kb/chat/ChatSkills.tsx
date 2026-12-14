import type { KbExternalItem, KbToolsSettings } from '../../api/kb/types.gen';
import { useReducedMotion } from '../ui/motionLevel';
import { PaperIcon } from '../paper/Icon';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { BbSkill } from '../../api/bbCapabilities';
import { errorText } from '../api/client';
import { useServices } from '../state/context';
import { Popover } from '../ui/Popover';

const origins: Record<BbSkill['scope'], string> = {
  'bb-builtin': 'Built in', 'bb-project': 'Project', 'bb-user': 'User', plugin: 'Plugin',
  'provider-project': 'Agent project', 'provider-user': 'Agent user', 'shared-project': 'Shared project', 'shared-user': 'Shared user',
};

export function useChatSkills(chatId: string | null, enabled: boolean) {
  const { bridge: { bbCapability: call } } = useServices();
  const [revision, reload] = useState(0);
  const [state, setState] = useState<{ chatId: string; skills: ReadonlyArray<BbSkill>; error?: string }>();
  useEffect(() => {
    if (!call || !chatId || !enabled) { return; }
    let live = true;
    void call({ op: 'skills.list', chatId }).then((result) => {
      if (result.kind !== 'skills') { throw new Error('Could not load skills.'); }
      if (live) { setState({ chatId, skills: result.skills }); }
    }).catch((error: unknown) => { if (live) { setState({ chatId, skills: [], error: errorText(error) }); } });
    return () => { live = false; };
  }, [call, chatId, enabled, revision]);
  const current = state?.chatId === chatId ? state : undefined;
  return { skills: current?.skills, error: current?.error, refresh: () => reload((value) => value + 1) };
}


interface Tool {
  id: string; name: string; description: string | null; command: string | null;
  enabled: boolean | null; origin: string; external?: KbExternalItem;
}

export function ChatSkills({ chatId }: { chatId: string | null }) {
  const { bridge: { bbCapability: call }, client, composer, ui, settings } = useServices();
  const reduced = useReducedMotion();
  const [library, setLibrary] = useState<KbToolsSettings>();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [instructions, setInstructions] = useState<string>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const { skills, error: listError, refresh } = useChatSkills(chatId, open);
  const native = !!chatId && !!call;
  useEffect(() => {
    if (!open) { return; }
    let live = true;
    void client.call('GET /kb/settings/tools').then((value) => { if (live) { setLibrary(value); } },
      (e: unknown) => { if (live) { setError(errorText(e)); } });
    return () => { live = false; };
  }, [client, open]);
  const external = (item: KbExternalItem): Tool => ({
    id: item.id, name: item.name, enabled: item.active, external: item, command: null,
    origin: item.built_in ? 'Built into SKAZ' : item.publisher || item.url || 'Library',
    description: item.warning || item.recipient || item.publisher || item.url || item.version || null,
  });
  const available: Tool[] = native ? (skills ?? []).map((s) => ({ ...s, origin: origins[s.scope] }))
    : (library?.skills ?? []).map(external);
  const tools = [...available, ...(library?.mcp ?? []).map(external)];
  const rows = tools.filter((item) => [item.name, item.command, item.description, ...item.external?.tools?.map((t) => t.name) ?? []]
    .some((field) => field?.toLowerCase().includes(query.trim().toLowerCase())));
  const skill = tools.find((item) => item.id === selected);
  const current = rows[active];
  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLElement>(null);
  const highlight = useRef<HTMLSpanElement>(null);
  const view = skill ? 'sheet' : 'list';
  useLayoutEffect(() => {
    const el = box.current;
    const pane = el?.querySelector<HTMLElement>(`[data-pane="${view}"]`);
    if (!el || !pane) { return; }
    const from = el.offsetHeight, to = pane.offsetHeight;
    el.style.height = `${to}px`;
    if (!reduced && Math.abs(from - to) > 2) {
      el.animate?.([{ height: `${from}px` }, { height: `${to}px` }], { duration: 420, easing: SPRING });
    }
  }, [view, open, instructions, query, library, skills, reduced, error]);
  useLayoutEffect(() => {
    const row = list.current?.querySelectorAll<HTMLElement>('.s9__row')[active];
    const hl = highlight.current;
    if (!hl) { return; }
    if (!row) { hl.style.opacity = '0'; return; }
    if (reduced || hl.style.opacity !== '1') { hl.style.transition = 'none'; }
    hl.style.transform = `translateY(${row.offsetTop}px)`;
    hl.style.height = `${row.offsetHeight}px`;
    void hl.offsetWidth;
    hl.style.transition = '';
    hl.style.opacity = '1';
    row.scrollIntoView?.({ block: 'nearest' });
  }, [active, open, query, library, skills, reduced]);
  useEffect(() => {
    if (view === 'sheet') { sheet.current?.querySelector('button')?.focus(); }
    else if (open) { box.current?.querySelector('input')?.focus(); }
  }, [view, open]);
  useEffect(() => {
    if (!call || !chatId || skill?.external || !selected || !open) { return; }
    let live = true;
    void call({ op: 'skills.get', chatId, skillId: selected }).then((result) => {
      if (result.kind !== 'skill') { throw new Error('Could not read this skill.'); }
      if (live) { setInstructions(result.content); }
    }).catch((error_: unknown) => { if (live) { setError(errorText(error_)); } });
    return () => { live = false; };
  }, [call, chatId, selected, open, skill?.external]);

  const inspectSkill = (id: string) => {
    setInstructions(undefined);
    setError('');
    setSelected(id);
  };
  const dismissTools = () => {
    setOpen(false);
    setQuery('');
    setActive(0);
    setSelected(undefined);
    setInstructions(undefined);
    setError('');
  };
  const manage = () => { dismissTools(); ui.getState().openSettings('skills'); };

  const toggle = async (item: Tool) => {
    if (saving || item.enabled === null) { return; }
    setSaving(true);
    setError('');
    try {
      if (item.external) {
        const group = item.external.kind === 'mcp' ? 'mcp' : 'skills';
        if (item.external.built_in && item.id === 'humanizer') {
          const result = await settings.getState().setSkillEnabled(item.id, !item.enabled);
          if (!result.ok) { throw new Error(result.error); }
        } else {
          await client.call('PATCH /kb/settings/tools/{item_id}', { path: { item_id: item.id }, body: { active: !item.enabled } });
        }
        setLibrary((prev) => prev && ({ ...prev, [group]: prev[group].map((t) => t.id === item.id ? { ...t, active: !item.enabled } : t) }));
      } else if (call && chatId) {
      const result = await call({ op: 'skills.setEnabled', chatId, skillId: item.id, enabled: !item.enabled });
      if (result.kind !== 'ok') { throw new Error('Could not change this skill.'); }
      refresh();
      void settings.getState().loadSkills();
      }
    } catch (error_) { setError(errorText(error_)); }
    finally { setSaving(false); }
  };
  const control = (item: Tool) => <button className="switch" type="button" role="switch" aria-label={item.name}
    aria-checked={item.enabled === true} disabled={item.enabled === null || saving}
    onClick={(event) => { event.stopPropagation(); void toggle(item); }} />;
  const navigate = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!current) { return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = (active + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      setActive(next);
      list.current?.children.item(next)?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      inspectSkill(current.id);
    } else if (event.key === ' ' && !query) {
      event.preventDefault();
      void toggle(current);
    }
  };

  return <>
    <button className="cmp-skills" ref={anchor} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => open ? dismissTools() : setOpen(true)}><PaperIcon name="wrench" /><span>Tools</span></button>

    <Popover open={open} anchorRef={anchor} placement="top-start" scope="window" width={448}
      label={skill?.name ?? 'Tools'} className="s9w" onClose={dismissTools}>
      <div className="s9" ref={box} data-view={view}>
        <div className="s9__track">
          <section className="s9__pane" data-pane="list" aria-label="Tools" ref={(node) => node?.toggleAttribute('inert', !!skill)}>
            <div className="s9__head">
              <label className="s9__q"><PaperIcon name="search" />
                <input value={query} placeholder="Find a tool" aria-label="Find a tool" autoComplete="off" spellCheck={false}
                  onKeyDown={navigate} onChange={(e) => { setQuery(e.target.value); setActive(0); }} /></label>
              <button className="s9__man" onClick={manage}>Manage</button>
            </div>
            <div className="s9__list" role="listbox" aria-label="Tools" ref={list}>
              <span className="s9__hl" aria-hidden="true" ref={highlight} />
              <div data-role="s9-rows">
                {rows.map((item, i) => {
                  const mcp = item.external?.kind === 'mcp';
                  return <Fragment key={item.id}>
                    {(i === 0 || (mcp && rows[i - 1]?.external?.kind !== 'mcp')) && <div className="s9__g">{mcp ? 'Connections · MCP' : 'Skills'}</div>}
                    <div className="s9__row" role="option" aria-selected={active === i} data-on={!!item.enabled}
                      onMouseEnter={() => setActive(i)} onClick={() => inspectSkill(item.id)}>
                      <span className="s9__t"><b>{item.name}{item.command && <code>{item.command}</code>}</b>
                        <small>{item.enabled === null ? 'Status not reported by the agent' : item.description || item.origin}</small></span>
                      {control(item)}<span className="s9__chev"><PaperIcon name="chevron-right" /></span>
                    </div>
                  </Fragment>;
                })}
                {(error || listError) && <p role="alert" className="s9__none">{error || listError}</p>}
                {!rows.length && !error && !listError && <p className="s9__none">{!library || (native && !skills) ? 'Reading skills…' :
                  query ? 'No tool matches «' + query + '»' : 'No skills reported.'}</p>}
              </div>
            </div>
            <div className="s9__foot"><span><kbd>↑</kbd><kbd>↓</kbd> choose</span><span><kbd>↵</kbd> open</span><span><kbd>Space</kbd> on or off</span></div>
          </section>
          <section className="s9__pane" data-pane="sheet" ref={sheet}>
            {skill && <div className="s9s">
              <div className="s9s__top"><button className="ib sm" aria-label="Back to tools" onClick={() => { setSelected(undefined); setError(''); }}>
                <PaperIcon name="arrow-left" /></button><b>{skill.name}</b></div>
              <p className="s9s__d">{skill.description}</p>
              <dl className="s9s__grid">
                {skill.command && <><dt>Command</dt><dd><code>{skill.command}</code></dd></>}
                <dt>Status</dt><dd>{control(skill)} {skill.enabled === null ? 'Not reported by the agent' : skill.enabled ? 'On' : 'Off'}</dd>
                <dt>Comes from</dt><dd>{skill.origin}</dd>
                {skill.external?.tools?.length ? <><dt>Tools</dt><dd>{skill.external.tools.map(t => <code key={t.name}>{t.name}</code>)}</dd></> : null}
              </dl>
              {error && <p role="alert">{error}</p>}
              {!skill.external && !error && <div className="s9s__src"><span>SKILL.md</span><pre>{instructions ?? 'Reading skill…'}</pre></div>}
              <div className="s9s__foot"><button className="btn ghost sm" onClick={manage}>Edit in Settings</button>
                {skill.command && skill.enabled !== false && <button className="btn fill sm" onClick={() => {
                  dismissTools(); composer.getState().push([{ kind: 'text', text: skill.command + ' ' }]);
                }}>Use {skill.command}</button>}
              </div>
            </div>}
          </section>
        </div>
      </div>
    </Popover>
  </>;
}
  const SPRING = 'linear(0, 0.0072, 0.0281, 0.0614, 0.1055 6.4%, 0.2196, 0.3567 13.6%, 0.5081 18.1%, 0.6585 23.2%, 0.7795 28.2%, 0.8762, 0.9476 39%, 0.9977 45%, 1.0279 52%, 1.0384 59%, 1.0326 68%, 1.0106 86%, 1)';

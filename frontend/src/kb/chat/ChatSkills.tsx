import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { BbSkill } from '../../api/bbCapabilities';
import { errorText } from '../api/client';
import { useServices } from '../state/context';
import { Button, Icon, IconButton } from '../ui';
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

export function ChatSkills({ chatId }: { chatId: string }) {
  const { bridge: { bbCapability: call }, composer, ui, settings } = useServices();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [instructions, setInstructions] = useState<string>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const { skills, error: listError, refresh } = useChatSkills(chatId, open);
  const rows = skills?.filter((item) => [item.name, item.command, item.description]
    .some((field) => field?.toLowerCase().includes(query.trim().toLowerCase()))) ?? [];
  const skill = skills?.find((item) => item.id === selected);
  const current = rows[active];
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!call || !selected || !open) { return; }
    let live = true;
    void call({ op: 'skills.get', chatId, skillId: selected }).then((result) => {
      if (result.kind !== 'skill') { throw new Error('Could not read this skill.'); }
      if (live) { setInstructions(result.content); }
    }).catch((error_: unknown) => { if (live) { setError(errorText(error_)); } });
    return () => { live = false; };
  }, [call, chatId, selected, open]);

  if (!call) { return null; }
  const close = () => { setSelected(undefined); setQuery(''); setError(''); setActive(0); setOpen(false); };
  const inspectSkill = (id: string) => {
    setInstructions(undefined);
    setError('');
    setSelected(id);
  };
  const manage = () => { close(); ui.getState().openSettings('skills'); };
  const toggle = async (item: BbSkill) => {
    if (saving || item.enabled === null) { return; }
    setSaving(true);
    setError('');
    try {
      const result = await call({ op: 'skills.setEnabled', chatId, skillId: item.id, enabled: !item.enabled });
      if (result.kind !== 'ok') { throw new Error('Could not change this skill.'); }
      refresh();
      void settings.getState().loadSkills();
    } catch (error_) { setError(errorText(error_)); }
    finally { setSaving(false); }
  };
  const control = (item: BbSkill) => (
    <button role="switch" type="button" aria-label={item.name} aria-checked={item.enabled === true}
      className="kb-chat-skills__switch" disabled={item.enabled === null || saving} onClick={() => void toggle(item)} />
  );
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
    <Button ref={anchor} size="sm" variant="quiet" aria-haspopup="dialog" aria-expanded={open}
      onClick={() => open ? close() : setOpen(true)}>Tools</Button>
    <Popover open={open} anchorRef={anchor} placement="top-start" width={390} label={skill?.name ?? 'Tools'}
      className="kb-chat-skills" onClose={close} autoFocus>
      {skill ? <>
        <div className="kb-chat-skills__head">
          <IconButton icon="chevronLeft" label="Back to skills" onClick={() => { setSelected(undefined); setError(''); }} />
          <b>{skill.name}</b>
        </div>
        <p>{skill.description}</p>
        <dl>
          {skill.command && <><dt>Command</dt><dd><code>{skill.command}</code></dd></>}
          <dt>Status</dt><dd>{control(skill)} {skill.enabled === null ? 'Not reported by the agent' : skill.enabled ? 'On' : 'Off'}</dd>
          <dt>Comes from</dt><dd>{origins[skill.scope]}</dd>
        </dl>
        <small>SKILL.md</small>
        {instructions !== undefined ? <pre>{instructions}</pre> : !error && <p>Reading skill…</p>}
        <footer>
          <Button variant="quiet" size="sm" onClick={manage}>Edit in Settings</Button>
          {skill.command && skill.enabled !== false &&
            <Button size="sm" variant="fill" onClick={() => {
              close();
              composer.getState().push([{ kind: 'text', text: skill.command + ' ' }]);
            }}>Use {skill.command}</Button>}
        </footer>
      </> : <>
        <div className="kb-chat-skills__head">
          <Icon name="search" size={15} />
          <input value={query} aria-label="Find a tool" placeholder="Find a tool" onKeyDown={navigate}
            onChange={(event) => { setQuery(event.currentTarget.value); setActive(0); }} />
          <Button variant="quiet" size="sm" onClick={manage}>Manage</Button>
        </div>
        <b>Skills</b>
        {!skills && <p>Reading skills…</p>}
        {skills && !rows.length && !listError && <p>{query ? 'No tool matches «' + query + '»' : 'No skills reported.'}</p>}
        <div ref={list} className="kb-chat-skills__rows">
          {rows.map((item, index) => (
            <div key={item.id} data-active={index === active} onMouseEnter={() => setActive(index)}>
              <button type="button" aria-label={'View ' + item.name} onClick={() => inspectSkill(item.id)}>
                <b>{item.name}</b> <code>{item.command}</code>
                <small>{item.enabled === null ? 'Status not reported by the agent' : item.description}</small>
              </button>
              {control(item)}
              <Icon name="chevronRight" size={13} />
            </div>
          ))}
        </div>
        <footer><small>↑ ↓ choose</small><small>Enter open</small><small>Space on or off</small></footer>
      </>}
      {(error || listError) && <p role="alert">{error || listError}</p>}
    </Popover>
  </>;
}

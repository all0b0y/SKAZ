import { useState } from 'react';
import type { KbNotifyRule } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useLoad } from '../document/useLoad';
import { useNotifications, useServices } from '../state/context';
import { Button, Switch } from '../ui';
import './inbox.css';

const descriptions = {
  decisions: ['Decisions', 'Disagreements, moved links, doubtful corrections'],
  materials_ready: ['Materials ready', 'When reading a material finishes'],
  connections: ['New connections', 'When the wiki links two pages'],
  exports: ['Exports', 'When an export finishes or fails'],
} as const;

export function NotificationRules({ onNavigate }: { onNavigate?: () => void }) {
  const { client, notifications } = useServices();
  const { state, set, reload } = useLoad('notify', () => client.call('GET /kb/settings/notifications'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const filter = useNotifications((s) => s.filter);
  const unread = useNotifications((s) => s.unread);
  const decisions = useNotifications((s) => s.requiresAction);
  async function change(body: KbNotifyRule) {
    setBusy(true);
    setError('');
    try { set(await client.call('PUT /kb/settings/notifications', { body })); }
    catch (error_) { setError(errorText(error_)); }
    finally { setBusy(false); }
  }
  return <div className="kb-side__scroll kb-notify-rules">
    {(['all', 'decide', 'updates'] as const).map((key, i) => (
      <button type="button" key={key} className="kb-notify-filter" aria-pressed={filter === key}
        onClick={() => { notifications.getState().setFilter(key); onNavigate?.(); }}>
        {['All', 'Decisions', 'Updates'][i]}<span>{[unread, decisions, null][i]}</span>
      </button>
    ))}
    <h3>Notify me about</h3>
    {state.value?.rules.map(({ kind, on }) => {
      const [title, detail] = descriptions[kind];
      return <div className="kb-notify-option" key={kind}>
        <div><b>{title}</b><p id={'notify-' + kind}>{detail}</p></div>
        <Switch checked={on} label={title} describedBy={'notify-' + kind} disabled={busy}
          onChange={(next) => void change({ kind, on: next })} />
      </div>;
    })}
    {state.load === 'error' && <p role="alert">{state.error} <Button onClick={reload}>Try again</Button></p>}
    {error && <p role="alert">{error}</p>}
    <p>Quiet while recording. Decisions wait, nothing pops up.</p>
  </div>;
}

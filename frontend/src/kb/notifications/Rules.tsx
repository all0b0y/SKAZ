import { PaperIcon } from '../paper/Icon';
import { useState } from 'react';
import type { KbNotifyRule } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useLoad } from '../document/useLoad';
import { useNotifications, useServices } from '../state/context';
import { Button } from '../ui';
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
  return <div className="sd-list">
    {(['all', 'decide', 'updates'] as const).map((key, i) => (
      <button type="button" key={key} className="sd-row" aria-current={filter===key} aria-pressed={filter === key}
        onClick={() => { notifications.getState().setFilter(key); onNavigate?.(); }}>
        <PaperIcon name={['bell','hand','bell-ring'][i]!}/><span className="t">{['All', 'Decisions', 'Updates'][i]}</span><span className="n">{[unread, decisions, null][i]||null}</span>
      </button>
    ))}
    <h3 className="sd-group">Notify me about</h3><div className="nb-rules">
    {state.value?.rules.map(({ kind, on }) => {
      const [title, detail] = descriptions[kind];
      return <div className="nb-rule" key={kind}>
        <span><b>{title}</b><small id={'notify-' + kind}>{detail}</small></span>
        <button className="switch" role="switch" aria-checked={on} aria-label={title} aria-describedby={'notify-' + kind} disabled={busy}
          onClick={() => void change({ kind, on: !on })} />
      </div>;
    })}
    </div>
    {state.load === 'error' && <p role="alert">{state.error} <Button onClick={reload}>Try again</Button></p>}
    {error && <p role="alert">{error}</p>}
    <p className="nb-quiet">Quiet while recording. Decisions wait, nothing pops up.</p>
  </div>;
}

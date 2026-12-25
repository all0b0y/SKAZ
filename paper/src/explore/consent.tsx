import { useCallback, useState } from 'react';
import { Dialog, get, invalidate, report, send } from '../core';
import type { KbScienceSettings } from '../types';

type Question = { what: string; answer: (allowed: boolean) => void };
/** Science catalogues are asked only after the user allowed it once. `allow` waits for the answer. */
export function useConsent() {
  const [question, ask] = useState<Question>();
  const [busy, wait] = useState(false);
  const allow = useCallback(async (what: string) => {
    try {
      const settings = await get<KbScienceSettings>('/kb/settings/science');
      return settings.enabled || await new Promise<boolean>(answer => { ask({ what, answer }); });
    } catch (error) { report(error); return false; }
  }, []);
  function close(allowed: boolean) {
    question?.answer(allowed);
    ask(undefined);
  }
  async function agree() {
    wait(true);
    try {
      await send<KbScienceSettings>('PUT', '/kb/settings/science', { enabled: true, consent: 'topics_dois_ids' });
      invalidate('settings:science');
      close(true);
    } catch (error) { report(error); }
    finally { wait(false); }
  }
  const dialog = question && <Dialog title="Allow science search?" onClose={() => { if (!busy) {close(false);} }}>
    <p>{question.what}</p>
    <p className="t-meta">SKAZ can send search topics, DOIs and paper IDs to scientific catalogues. Your configured models may be used to compare results.</p>
    <div className="dialog__foot"><button type="button" className="btn ghost" disabled={busy} onClick={() => close(false)}>Cancel</button>
      <button type="button" className="btn fill" disabled={busy} onClick={() => void agree()}>Allow and continue</button></div>
  </Dialog>;
  return { allow, dialog };
}
export type Allow = ReturnType<typeof useConsent>['allow'];

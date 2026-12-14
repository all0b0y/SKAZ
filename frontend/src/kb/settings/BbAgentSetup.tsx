import { useCallback, useEffect, useState } from 'react';
import { BB_PROVIDER_BY_ENGINE } from '../../api/bbProviders';
import type { BbProviderEngine, BbProviderHealth, BbProviderRequest, BbProviderResult, BbProviderStatus } from '../../api/bbProviders';
import { Button, Modal } from '../ui';
import { EngineBadge } from '../ui/EngineBadge';
import { useServices } from '../state/context';

const AGENT = {
  codex: { name: 'Codex', account: 'ChatGPT subscription', docs: 'https://developers.openai.com/codex/cli' },
  hermes: { name: 'Hermes Agent', account: 'Your Hermes models and providers', docs: 'https://hermesagent.com/docs/getting-started/installation' },
  opencode: { name: 'OpenCode', account: 'Your OpenCode providers', docs: 'https://opencode.ai/docs/' },
};

const HEALTH: Readonly<Record<BbProviderHealth, string>> = {
  ready: 'Connected', detected: 'Installed', not_installed: 'Not installed', not_detected: 'Not detected',
  unauthenticated: 'Not signed in', expired: 'Sign-in expired', unsupported_version: 'Needs an update', needs_restart: 'Restart to check', unknown: 'Unavailable',
};

async function request(payload: BbProviderRequest): Promise<BbProviderResult> {
  try {
    return await window.skaz.bbProvider?.(payload) ?? { ok: false, error: 'The private agent service is unavailable.' };
  } catch { return { ok: false, error: 'The private agent service is unavailable.' }; }
}

function signInLink(text: string): string | undefined {
  for (const match of text.matchAll(/https:\/\/[^\s<>"']+/gu)) {
    const value = match[0].replace(/[),.]+$/u, '');
    if (URL.canParse(value)) { return value; }
  }
  return undefined;
}

export function BbAgentSetup({ engine, variant = 'row' }: { engine: BbProviderEngine; variant?: 'row' | 'card' }) {
  const { agents } = useServices();
  const providerId = BB_PROVIDER_BY_ENGINE[engine];
  const { name, account, docs } = AGENT[engine];
  const [status, setStatus] = useState<BbProviderStatus>();
  const [busy, setBusy] = useState<'check' | 'install' | 'sign-in' | 'enable' | null>(null);
  const [installing, setInstalling] = useState(false);
  const [setup, setSetup] = useState(false);
  const [active, setActive] = useState(false);
  const [nativeOutput, setNativeOutput] = useState('');
  const [input, setInput] = useState('');
  const [consent, setConsent] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean }>();

  const refresh = useCallback(async () => {
    const result = await request({ action: 'statuses', providerId });
    if (result.ok && result.action === 'statuses' && result.providers[0]) {
      setStatus(result.providers[0]);
      return true;
    }
    return false;
  }, [providerId]);

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const initial = async () => {
      const ok = await refresh();
      if (!mounted || ok) { return; }
      if (attempts++ < 12) { timer = setTimeout(() => void initial(), 500); }
      else { setMessage({ text: 'The agent service could not check this provider. Try Check again.', error: true }); }
    };
    void initial();
    return () => { mounted = false; clearTimeout(timer); };
  }, [refresh]);

  useEffect(() => {
    if (!installing) { return undefined; }
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const follow = async () => {
      const result = await request({ action: 'installStatus', providerId });
      if (!current) { return; }
      if (result.ok && result.action === 'installStatus' && result.install.status === 'running') {
        timer = setTimeout(() => void follow(), 1000);
        return;
      }
      setInstalling(false);
      if (!result.ok || result.action !== 'installStatus'
        || (result.install.status !== 'completed' && result.install.status !== 'restart_required')) {
        setMessage({ text: 'The installation did not finish. Check this provider before trying again.', error: true });
      }
      await refresh();
      void agents.getState().refresh();
    };
    timer = setTimeout(() => void follow(), 1000);
    return () => { current = false; clearTimeout(timer); };
  }, [agents, installing, providerId, refresh]);

  useEffect(() => {
    if (!active) { return undefined; }
    let current = true;
    let sinceSeq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const follow = async () => {
      const result = await request({ action: 'signInOutput', providerId, sinceSeq });
      if (!current) { return; }
      if (!result.ok || result.action !== 'signInOutput') {
        setMessage({ text: 'The native setup could not be read. Close it and try again.', error: true });
        return;
      }
      const progress = result.signIn;
      sinceSeq = progress.nextSeq;
      setNativeOutput((previous) => (previous + progress.output).slice(-16_384));
      if (progress.status === 'starting' || progress.status === 'running') {
        timer = setTimeout(() => void follow(), 350);
        return;
      }
      setActive(false);
      setMessage(progress.status === 'finished' && progress.exitCode === 0
        ? { text: 'Native setup finished.', error: false }
        : { text: 'Native setup stopped before it finished.', error: true });
      await refresh();
      void agents.getState().refresh();
    };
    void follow();
    return () => {
      current = false;
      clearTimeout(timer);
      void request({ action: 'cancelSignIn', providerId });
    };
  }, [active, agents, providerId, refresh]);

  const check = async () => {
    setBusy('check');
    setMessage(undefined);
    if (!await refresh()) { setMessage({ text: 'This provider could not be checked. Try again.', error: true }); }
    else { void agents.getState().refresh(); }
    setBusy(null);
  };

  const install = async (kind: 'install' | 'update') => {
    setBusy('install');
    setMessage(undefined);
    const result = await request({ action: 'install', providerId, kind });
    if (!result.ok) { setMessage({ text: result.error, error: true }); }
    else if (result.action === 'install' && result.install.status === 'running') { setInstalling(true); }
    else { await refresh(); }
    setBusy(null);
  };

  const startSetup = async () => {
    setBusy('sign-in');
    setNativeOutput('');
    setMessage(undefined);
    const result = await request({ action: 'startSignIn', providerId, consent });
    if (result.ok) { setActive(true); setSetup(true); }
    else { setMessage({ text: result.error, error: true }); }
    setBusy(null);
  };

  const enable = async () => {
    setBusy('enable');
    const result = await request({ action: 'setEnabled', providerId, enabled: true });
    if (result.ok && result.action === 'setEnabled') { setStatus(result.providers[0]); void agents.getState().refresh(); }
    else if (!result.ok) { setMessage({ text: result.error, error: true }); }
    setBusy(null);
  };

  const sendInput = async (value: string) => {
    const result = await request({ action: 'signInInput', providerId, input: value });
    if (!result.ok) { setMessage({ text: result.error, error: true }); }
  };

  const close = () => { setActive(false); setSetup(false); setInput(''); setNativeOutput(''); };
  const healthLabel = status ? HEALTH[status.health] : message?.error ? 'Unavailable' : 'Checking…';
  const providerStatus = installing ? 'Installing…' : status && !status.enabled && status.health !== 'unknown' ? 'Disabled' : healthLabel;
  const link = signInLink(nativeOutput);
  const missing = status?.health === 'not_detected' || status?.health === 'not_installed';
  const actions = (
    <>
      {status && !status.enabled && status.health !== 'unknown' && <Button size="sm" busy={busy === 'enable'} onClick={() => void enable()}>Enable</Button>}
      {status?.canInstall && <Button size="sm" variant="fill" busy={busy === 'install'} disabled={installing} onClick={() => void install('install')}>Install</Button>}
      {status?.canUpdate && !status.canInstall && <Button size="sm" busy={busy === 'install'} disabled={installing} onClick={() => void install('update')}>Update</Button>}
      {status?.canSignIn && <Button size="sm" variant="fill" busy={busy === 'sign-in'} disabled={active || (engine === 'codex' && !consent)}
        onClick={() => void startSetup()}>{engine === 'codex' ? 'Sign in' : 'Set up account'}</Button>}
      <Button size="sm" variant="quiet" busy={busy === 'check'} disabled={installing} onClick={() => void check()}>Check</Button>
    </>
  );
  const details = (
    <>
      {((missing && !status.canInstall) || status?.health === 'unsupported_version') && (
        <p className="kb-agentcard__msg">
          {status?.health === 'unsupported_version' ? 'Update' : 'Install'} {name} using its official instructions, then choose Check.{' '}
          <a className="kb-md__link" href={docs} target="_blank" rel="noreferrer noopener">Installation instructions</a>
        </p>
      )}
      {status?.health === 'needs_restart' && (
        <p className="kb-agentcard__msg">Reopen SKAZ to detect the new {name} installation and set up your account.</p>
      )}
      {engine === 'codex' && status?.canSignIn && (
        <label className="kb-agentcard__consent">
          <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
          I understand that questions and material text go to OpenAI through my ChatGPT account
        </label>
      )}
      {message && !setup && <p className={message.error ? 'kb-inline-error kb-inline-error--flat' : 'kb-agentcard__msg'}
        role={message.error ? 'alert' : 'status'}>{message.text}</p>}
      <Modal open={setup} onClose={close} title={`Set up ${name}`} className="kb-confirm">
        <div className="kb-confirm__body">
          {link && <a className="kb-md__link" href={link} target="_blank" rel="noreferrer noopener">Open the sign-in page</a>}
          {nativeOutput && <pre className="kb-agentcard__msg" style={{ maxHeight: 260, overflowY: 'auto', whiteSpace: 'pre-wrap' }}>{nativeOutput}</pre>}
          {message && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
          {active && (
            <form onSubmit={(event) => { event.preventDefault(); void sendInput(`${input}\r`); setInput(''); }}>
              <input aria-label="Provider response" className="kb-attachform__input" type="password" value={input}
                maxLength={1023} autoComplete="off" onChange={(event) => setInput(event.target.value)} />
              <Button size="sm" type="button" onClick={() => void sendInput('\u001B[A')}>Up</Button>
              <Button size="sm" type="button" onClick={() => void sendInput('\u001B[B')}>Down</Button>
              <Button size="sm" type="submit">Continue</Button>
            </form>
          )}
        </div>
        <footer className="kb-confirm__foot"><Button onClick={close}>{active ? 'Cancel' : 'Done'}</Button></footer>
      </Modal>
    </>
  );
  const label = <span className={`kb-status${status?.health === 'ready' && status.enabled ? ' kb-status--ok' : ' kb-muted'}`} role="status">
    {providerStatus}{status?.version ? ` · ${status.version}` : ''}
  </span>;
  if (variant === 'row') {
    return <div className="kb-agentrow" data-engine={engine}>
      <div className="kb-agentrow__line">{label}{actions}</div>
      {engine === 'hermes' && status?.canSignIn && <div className="kb-own-server">
        <div><strong>Own OpenAI-compatible server</strong>
          <p className="kb-srow__hint">Set up the address and key in Hermes.</p>
        </div>
        <Button size="sm" disabled={!!busy || active || installing} onClick={() => void startSetup()}>Open Hermes setup</Button>
      </div>}
      {details}
    </div>;
  }
  return (
    <li className="kb-agentcard" data-engine={engine}>
      <div className="kb-agentcard__head">
        <EngineBadge engine={engine} size={32} />
        <b className="kb-agentcard__name">{name}</b>
        <span className="kb-muted kb-agentcard__account">· {account}</span>
        <span className="kb-head__spacer" />
        <span className="kb-agentcard__st">{label}</span>
        <span className="kb-agentcard__acts">{actions}</span>
      </div>
      {details}
    </li>
  );
}

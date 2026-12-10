import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { KbAgent } from '../../api/kb/types.gen';
import type { FakeWorld } from '../test/fakeKb';
import { accountsWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

type Status = Pick<KbAgent, 'state' | 'reason' | 'signed_in' | 'action'>;
const signedOut: Status = { state: 'signed_out', reason: 'Sign in to OpenCode.', signed_in: false, action: 'login' };
const ready: Status = { state: 'ready', reason: null, signed_in: true, action: null };
const unavailable = (reason: string): Status => ({ state: 'unavailable', reason, signed_in: false, action: null });
const notInstalled: Status = { state: 'not_installed', reason: null, signed_in: false, action: 'install' };
const failure = 'OpenCode couldn’t verify its providers.';

function setOpenCode(world: FakeWorld, status: Partial<KbAgent>) {
  const agent = world.agents.agents.find((a) => a.id === 'opencode');
  if (!agent) { throw new Error('Missing OpenCode fixture'); }
  Object.assign(agent, status);
}

async function openOpenCode(initial = signedOut) {
  const world = accountsWorld();
  setOpenCode(world, { ...initial, installed: initial.state !== 'not_installed' });
  const { fake, services } = renderKb({ world });
  const user = userEvent.setup();
  await screen.findByRole('navigation', { name: 'Sections' });
  fireEvent.keyDown(window, { key: ',', metaKey: true });
  const dialog = within(await screen.findByRole('dialog', { name: 'Settings' }));
  fireEvent.click(dialog.getByRole('button', { name: /^Accounts & keys/ }));
  const row = within(await dialog.findByRole('group', { name: 'OpenCode' }));
  await row.findByRole('button', { name: 'Check' });
  const refresh = async (status?: Status) => {
    if (status) { setOpenCode(fake.world, status); }
    // The real store reads the next fixture snapshot with the card still mounted.
    await act(async () => { await services.agents.getState().refresh(); });
  };
  const click = async (name: string) => { await user.click(row.getByRole('button', { name })); };
  const check = async (status: Status) => {
    setOpenCode(fake.world, status);
    await click('Check');
  };
  return { row, fake, refresh, click, check };
}

describe('Settings → Accounts & keys: Check feedback', () => {
  it('keeps an unchanged warning, drops it when a fresh read says Connected, and does not bring it back', async () => {
    const { row, check, refresh } = await openOpenCode();
    await check(unavailable(failure));
    expect(await row.findByRole('alert')).toHaveTextContent(failure);
    expect(row.getByText('Unavailable')).toBeInTheDocument();

    await refresh(unavailable(failure));
    expect(row.getByRole('alert')).toHaveTextContent(failure);
    await refresh(ready);
    expect(row.getByText(/^Connected · /)).toBeInTheDocument();
    expect(row.queryByText(failure)).not.toBeInTheDocument();

    await refresh(unavailable(failure));
    expect(row.getByText('Unavailable')).toBeInTheDocument();
    expect(row.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('drops Connected. when a fresh read says Not signed in, even if the agent later reconnects', async () => {
    const { row, check, refresh } = await openOpenCode();
    await check(ready);
    expect(await row.findByRole('status')).toHaveTextContent('Connected.');
    await refresh(signedOut);
    expect(row.getByText('Not signed in')).toBeInTheDocument();
    expect(row.getByRole('button', { name: 'Sign in' })).toBeEnabled();
    expect(row.queryByText('Connected.')).not.toBeInTheDocument();

    await refresh(ready);
    expect(row.getByText(/^Connected · /)).toBeInTheDocument();
    expect(row.queryByText('Connected.')).not.toBeInTheDocument();
  });

  it('drops an old Check reason when a fresh read changes the reason but not the state', async () => {
    const { row, check, refresh } = await openOpenCode();
    await check(unavailable(failure));
    expect(await row.findByRole('alert')).toHaveTextContent(failure);
    await refresh(unavailable('OpenCode no longer has a provider configured.'));
    expect(row.getByText('Unavailable')).toBeInTheDocument();
    expect(row.queryByText(failure)).not.toBeInTheDocument();
  });

  it('keeps a Check request error when a catalog read fails to provide a newer status', async () => {
    const { row, fake, click, refresh, check } = await openOpenCode();
    fake.world.failures['POST /kb/agents/opencode/check'] = { status: 503, detail: 'Check timed out.' };
    await click('Check');
    expect(await row.findByRole('alert')).toHaveTextContent('Check timed out.');
    fake.world.failures['GET /kb/agents'] = { status: 503, detail: 'Catalog read failed.' };
    await refresh();
    expect(row.getByRole('alert')).toHaveTextContent('Check timed out.');

    delete fake.world.failures['POST /kb/agents/opencode/check'];
    await check(ready);
    expect(await row.findByText('Connected.')).toBeInTheDocument();
    expect(row.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    { name: 'Sign in', endpoint: 'login', initial: signedOut, detail: 'OpenCode couldn’t start sign-in.' },
    { name: 'Install', endpoint: 'install', initial: notInstalled, detail: 'OpenCode couldn’t start installation.' },
  ])('keeps the $name request error through a status change', async ({ name, endpoint, initial, detail }) => {
    const { row, fake, click, refresh } = await openOpenCode(initial);
    fake.world.failures[`POST /kb/agents/opencode/${endpoint}`] = { status: 409, detail };
    await click(name);
    expect(await row.findByRole('alert')).toHaveTextContent(detail);
    await refresh(unavailable('OpenCode is temporarily unavailable.'));
    expect(row.getByText('Unavailable')).toBeInTheDocument();
    expect(row.getByRole('alert')).toHaveTextContent(detail);
  });

  it('keeps the result of a Terminal sign-in after a catalog refresh', async () => {
    const { row, fake, click, refresh } = await openOpenCode();
    fake.world.signIns = { opencode: 'failed' };
    await click('Sign in');
    const message = 'OpenCode stopped before it finished in Terminal. Try again.';
    expect(await row.findByRole('status')).toHaveTextContent(message);
    await refresh(unavailable('OpenCode is temporarily unavailable.'));
    expect(row.getByText('Unavailable')).toBeInTheDocument();
    expect(row.getByRole('status')).toHaveTextContent(message);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { accountsWorld, agent } from '../test/fixtures';
import { createBrowserFake } from '../test/browserFake';
import { createFakeBridge } from '../test/fakeBridge';

// Settings → Accounts & keys v3 (confirmed 2026-10-21): Sign out of every agent from ⋯ next to Check,
// with a confirmation saying what stops working; sign-in that checks itself (Codex opens the
// browser at once, Terminal sign-ins are checked as soon as Terminal finishes).

const openAccounts = async () => {
  await screen.findByRole('navigation', { name: 'Sections' });
  fireEvent.keyDown(window, { key: ',', metaKey: true });
  const dialog = await screen.findByRole('dialog', { name: 'Settings' });
  fireEvent.click(within(dialog).getByRole('button', { name: /^Accounts & keys/ }));
  return dialog;
};
const row = (dialog: HTMLElement, label: string) => within(dialog).getByRole('group', { name: label });
const missingCatalogGate = () => { throw new Error('No catalog gate'); };

afterEach(() => { vi.restoreAllMocks(); });

it('[feature:settings.agents] checks a connected agent and makes it the default for new chats', async () => {
  const world = accountsWorld();
  world.agents.default = 'codex';
  const { fake } = renderKb({ world });
  const user = userEvent.setup();
  const sheet = await openAccounts();
  const hermes = within(row(sheet, 'Hermes Agent'));
  const manage = hermes.getByRole('button', { name: 'Manage' });
  await user.click(manage);
  expect(manage).toHaveAttribute('aria-expanded', 'true');
  const panel = within(hermes.getByRole('region', { name: 'Hermes Agent settings' }));
  await user.click(panel.getByRole('button', { name: 'Make default' }));
  expect(await panel.findByText('Default agent')).toBeVisible();
  expect(fake.world.agents.default).toBe('hermes');
  const checks = () => fake.calls.filter(req => req.method === 'POST' && req.path === '/kb/agents/hermes/check');
  const before = checks().length;
  await user.click(hermes.getByRole('button', { name: 'Check' }));
  await waitFor(() => expect(checks()).toHaveLength(before + 1));
  expect(await hermes.findByText('Connected.')).toBeVisible();
  await user.click(manage);
  expect(manage).toHaveAttribute('aria-expanded', 'false');
});

const setupHint = 'No agent is ready';
const signedOutWorld = () => {
  const world = accountsWorld();
  world.agents.agents = [
    agent('codex', 'Codex', 'signed_out'),
    agent('claude_code', 'Claude Code', 'not_installed'),
    agent('hermes', 'Hermes Agent', 'unavailable', { action: 'check', reason: 'Hermes could not read its settings.' }),
    agent('opencode', 'OpenCode', 'signed_out'),
  ];
  return world;
};

async function openAccountsWithControlledCatalog() {
  const world = signedOutWorld();
  world.agents.agents[1] = agent('claude_code', 'Claude Code', 'signed_out');
  world.agents.agents[2] = agent('hermes', 'Hermes Agent', 'signed_out');
  const fake = createFakeBridge(world);
  let gate: Promise<void> | undefined;
  let sawHeldGet = false;
  const request: typeof fake.bridge.request = async <T,>(req: Parameters<typeof fake.bridge.request>[0]) => {
    if (req.method === 'GET' && req.path === '/kb/agents' && gate) {
      const captured = fake.bridge.request<T>(req);
      sawHeldGet = true;
      await gate;
      return captured;
    }
    return fake.bridge.request<T>(req);
  };
  const { services } = renderKb({ world, bridge: { request } });
  const dialog = await openAccounts();
  const accounts = within(dialog);
  expect(await accounts.findAllByText(setupHint)).toHaveLength(1);
  const opencode = within(row(dialog, 'OpenCode'));
  const codex = within(row(dialog, 'Codex'));

  const holdCatalog = () => {
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    sawHeldGet = false;
    let requested!: Promise<void>;
    act(() => { requested = services.agents.getState().refresh(); });
    expect(sawHeldGet).toBe(true);
    return () => act(async () => { gate = undefined; release(); await requested; });
  };
  const check = () => fireEvent.click(opencode.getByRole('button', { name: 'Check' }));
  return { fake, accounts, opencode, codex, holdCatalog, check };
}

describe('Accounts & keys: GET and Check response order', () => {
  const checkFailure = 'OpenCode status could not be checked.';

  it('keeps a newer ready Check and still applies the older GET to its unaffected neighbor', async () => {
    const { fake, accounts, opencode, codex, holdCatalog, check } = await openAccountsWithControlledCatalog();
    fake.world.agents.agents[0] = agent('codex', 'Codex', 'unavailable', { reason: 'Codex is unavailable.' });
    const answerOldGet = holdCatalog();
    fake.world.agents.agents[3] = agent('opencode', 'OpenCode', 'ready');
    check();
    expect(await opencode.findByText(/^Connected ·/)).toBeVisible();
    await answerOldGet();
    expect(opencode.getByText(/^Connected ·/)).toBeVisible();
    expect(codex.getByText('Unavailable')).toBeVisible();
    expect(accounts.queryByText(setupHint)).not.toBeInTheDocument();
  });

  it('clears the old Check error after a newer GET confirms all four agents are signed out', async () => {
    const { fake, accounts, opencode, holdCatalog, check } = await openAccountsWithControlledCatalog();
    fake.world.failures['POST /kb/agents/opencode/check'] = { status: 503, detail: checkFailure };
    check();
    expect(await opencode.findByRole('alert')).toHaveTextContent(checkFailure);
    expect(accounts.queryByText(setupHint)).not.toBeInTheDocument();
    await holdCatalog()();
    expect(opencode.queryByRole('alert')).not.toBeInTheDocument();
    expect(accounts.getAllByText(setupHint)).toHaveLength(1);
    expect(accounts.getAllByRole('button', { name: 'Sign in' })).toHaveLength(4);
  });

  it('does not clear a newer Check error with a GET started before that error', async () => {
    const { fake, accounts, opencode, codex, holdCatalog, check } = await openAccountsWithControlledCatalog();
    fake.world.agents.agents[0] = agent('codex', 'Codex', 'unavailable', { reason: 'Codex is unavailable.' });
    const answerOldGet = holdCatalog();
    fake.world.failures['POST /kb/agents/opencode/check'] = { status: 503, detail: checkFailure };
    check();
    expect(await opencode.findByRole('alert')).toHaveTextContent(checkFailure);
    await answerOldGet();
    expect(opencode.getByRole('alert')).toHaveTextContent(checkFailure);
    expect(codex.getByText('Unavailable')).toBeVisible();
    expect(accounts.queryByText(setupHint)).not.toBeInTheDocument();
  });
});

describe('Accounts & keys: the shared agent setup hint', () => {
  it('waits for the catalog, then shows one hint alongside all known rows and their actions', async () => {
    const world = signedOutWorld();
    const { bridge } = createBrowserFake(world);
    let release: () => void = missingCatalogGate;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const request: typeof bridge.request = async (req) => {
      if (req.method === 'GET' && req.path === '/kb/agents') { await gate; }
      return bridge.request(req);
    };
    renderKb({ world, bridge: { request } });
    const dialog = await openAccounts();
    const accounts = within(dialog);
    // The read stays held while the settings modal finishes its entrance animation.
    await waitFor(() => expect(within(row(dialog, 'Codex')).getByText('Reading…')).toBeVisible());
    expect(accounts.queryByText(setupHint)).not.toBeInTheDocument();
    release();
    expect(await accounts.findAllByText(setupHint)).toHaveLength(1);
    expect(within(row(dialog, 'Codex')).getByText('Not signed in')).toBeVisible();
    expect(within(row(dialog, 'Codex')).getByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(within(row(dialog, 'Claude Code')).getByRole('button', { name: 'Install' })).toBeVisible();
    expect(within(row(dialog, 'Hermes Agent')).getByText('Hermes could not read its settings.')).toBeVisible();
    expect(within(row(dialog, 'Hermes Agent')).getByRole('button', { name: 'Check again' })).toBeVisible();
  });

  it('does not infer a missing or a still-preparing status', async () => {
    const world = signedOutWorld();
    world.agents.agents.splice(3, 1);
    world.agents.agents[2] = agent('hermes', 'Hermes Agent', 'preparing');
    const { fake } = renderKb({ world });
    const dialog = await openAccounts();
    expect(await within(row(dialog, 'Hermes Agent')).findByText('Checking')).toBeVisible();
    expect(within(dialog).queryByText(setupHint)).not.toBeInTheDocument();
    fake.world.agents.agents[2] = agent('hermes', 'Hermes Agent', 'signed_out');
    fireEvent.click(within(row(dialog, 'Hermes Agent')).getByRole('button', { name: 'Check' }));
    expect(await within(row(dialog, 'Hermes Agent')).findByText('Not signed in')).toBeVisible();
    expect(within(dialog).queryByText(setupHint)).not.toBeInTheDocument();
  });

  it('keeps a failed check visible, then suppresses the hint when one agent becomes ready', async () => {
    const { fake } = renderKb({ world: signedOutWorld() });
    const dialog = await openAccounts();
    const accounts = within(dialog);
    expect(await accounts.findAllByText(setupHint)).toHaveLength(1);
    const opencode = within(row(dialog, 'OpenCode'));
    fake.world.failures['POST /kb/agents/opencode/check'] = { status: 503, detail: 'OpenCode status could not be checked.' };
    fireEvent.click(opencode.getByRole('button', { name: 'Check' }));
    expect(await opencode.findByRole('alert')).toHaveTextContent('OpenCode status could not be checked.');
    expect(accounts.queryByText(setupHint)).not.toBeInTheDocument();
    delete fake.world.failures['POST /kb/agents/opencode/check'];
    fake.world.agents.agents[3] = agent('opencode', 'OpenCode', 'ready');
    fireEvent.click(opencode.getByRole('button', { name: 'Check' }));
    expect(await opencode.findByText(/^Connected ·/)).toBeVisible();
    expect(opencode.queryByRole('alert')).not.toBeInTheDocument();
    expect(accounts.queryByText(setupHint)).not.toBeInTheDocument();
  });

  it('does not replace an individual sign-in failure with the shared hint', async () => {
    const world = signedOutWorld();
    world.failures['POST /kb/agents/opencode/login'] = { status: 503, detail: 'OpenCode could not start sign-in.' };
    renderKb({ world });
    const dialog = await openAccounts();
    const opencode = within(row(dialog, 'OpenCode'));
    fireEvent.click(await opencode.findByRole('button', { name: 'Sign in' }));
    expect(await opencode.findByRole('alert')).toHaveTextContent('OpenCode could not start sign-in.');
    expect(opencode.getByRole('button', { name: 'Sign in' })).toBeEnabled();
    expect(within(dialog).getAllByText(setupHint)).toHaveLength(1);
  });
});

describe('Settings → Accounts & keys → agents: Sign out from ⋯', () => {
  it('Codex: ⋯ → Sign out… asks first, says nothing in the library is deleted, then signs out of SKAZ’s Codex only', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: accountsWorld() });
    const dialog = await openAccounts();
    const codex = row(dialog, 'Codex');
    expect(await within(codex).findByText(/Connected/)).toBeInTheDocument();
    expect(within(codex).queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument(); // not a visible button
    await user.click(within(codex).getByRole('button', { name: 'More for Codex' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out…' }));
    const confirm = await screen.findByRole('dialog', { name: 'Sign out of Codex?' });
    expect(confirm).toHaveTextContent('Chats and wiki updates on Codex stop until you sign in again.');
    expect(confirm).toHaveTextContent('Nothing in your library is deleted.');
    expect(confirm).toHaveTextContent('Codex in other apps stays signed in.');
    expect(fake.calls.some((c) => c.path === '/kb/agents/codex/logout')).toBe(false);
    await user.click(within(confirm).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/agents/codex/logout' })));
    expect(await within(codex).findByText('Not signed in')).toBeInTheDocument();
    expect(within(codex).getByRole('status')).toHaveTextContent('Signed out of Codex in SKAZ. Codex in other apps stays signed in.');
  });

  it('OpenCode signs out of SKAZ’s own OpenCode folder', async () => {
    const user = userEvent.setup();
    const world = accountsWorld();
    Object.assign(world.agents.agents.find((a) => a.id === 'opencode')!, { state: 'ready', signed_in: true, reason: null, action: null });
    const { fake } = renderKb({ world });
    const dialog = await openAccounts();
    const opencode = row(dialog, 'OpenCode');
    await user.click(await within(opencode).findByRole('button', { name: 'More for OpenCode' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out…' }));
    const confirm = await screen.findByRole('dialog', { name: 'Sign out of OpenCode?' });
    expect(confirm).toHaveTextContent('OpenCode outside SKAZ is not changed.');
    await user.click(within(confirm).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/agents/opencode/logout' })));
    expect(await within(opencode).findByText('Not signed in')).toBeInTheDocument();
  });

  it('Claude Code signs out of SKAZ’s own Claude Code (N6); Hermes’ ⋯ only checks again (its providers sign out one by one)', async () => {
    // Migrated (N6 batch B5): Claude Code’s Sign out… was disabled ("in Claude Code itself") because SKAZ
    // used this Mac’s own sign-in. Since decision 14 it has its own sign-in in SKAZ and signs out normally.
    const user = userEvent.setup();
    const { fake } = renderKb({ world: accountsWorld() });
    const dialog = await openAccounts();
    const claude = row(dialog, 'Claude Code');
    await user.click(await within(claude).findByRole('button', { name: 'More for Claude Code' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out…' }));
    const confirm = await screen.findByRole('dialog', { name: 'Sign out of Claude Code?' });
    expect(confirm).toHaveTextContent('SKAZ’s own Claude Code signs out.');
    expect(confirm).toHaveTextContent('Nothing in your library is deleted.');
    expect(confirm).toHaveTextContent('Claude Code in Terminal and other apps stays signed in.');
    await user.click(within(confirm).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/agents/claude_code/logout' })));
    expect(await within(claude).findByText('Not signed in')).toBeInTheDocument();
    expect(within(claude).getByRole('status')).toHaveTextContent('Signed out of Claude Code in SKAZ. Claude Code in other apps stays signed in.');
    expect(within(claude).getByRole('note')).toHaveTextContent(
      'Claude Code in SKAZ has its own sign-in, separate from Claude Code in Terminal and other apps.');

    await user.click(within(row(dialog, 'Hermes Agent')).getByRole('button', { name: 'More for Hermes Agent' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Check again']);
    await user.click(within(menu).getByRole('menuitem', { name: 'Check again' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/agents/hermes/check' })));
  });

  it('a refused sign-out is said, and the agent stays as it was', async () => {
    const user = userEvent.setup();
    const world = accountsWorld();
    world.failures['POST /kb/agents/codex/logout'] = { status: 409, detail: 'SKAZ couldn’t sign out of Codex: Check the Codex connection first' };
    renderKb({ world });
    const dialog = await openAccounts();
    const codex = row(dialog, 'Codex');
    await user.click(await within(codex).findByRole('button', { name: 'More for Codex' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out…' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Sign out of Codex?' })).getByRole('button', { name: 'Sign out' }));
    expect(await within(codex).findByRole('alert')).toHaveTextContent('Check the Codex connection first');
    expect(within(codex).getByText(/Connected/)).toBeInTheDocument();
  });
});

describe('Settings → Accounts & keys → agents: sign-in that checks itself', () => {
  it('Codex opens the sign-in page the backend returned at once and checks as soon as the sign-in completes', async () => {
    const user = userEvent.setup();
    const world = accountsWorld();
    Object.assign(world.agents.agents.find((a) => a.id === 'codex')!, { state: 'signed_out', signed_in: false, action: 'login', reason: 'Sign in with ChatGPT to use Codex.' });
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    const { fake } = renderKb({ world });
    const dialog = await openAccounts();
    const codex = row(dialog, 'Codex');
    await user.click(await within(codex).findByRole('checkbox'));
    await user.click(within(codex).getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(opened).toHaveBeenCalledWith('https://auth.openai.com/authorize?fake=1', '_blank', 'noopener'));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'GET', path: '/kb/agents/codex/sign-in' })));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/agents/codex/check' })));
    expect(await within(codex).findByText('Signed in. Codex is connected.')).toBeInTheDocument();
    expect(within(codex).getByText(/Connected/)).toBeInTheDocument();
  });

  it('a Terminal sign-in says to finish in Terminal, and when Terminal stops with an error says so', async () => {
    const user = userEvent.setup();
    const world = accountsWorld();
    world.signIns = { opencode: 'waiting' };
    const { fake } = renderKb({ world });
    const dialog = await openAccounts();
    const opencode = row(dialog, 'OpenCode');
    await user.click(await within(opencode).findByRole('button', { name: 'Sign in' }));
    expect(await within(opencode).findByText(/Finish in Terminal/)).toHaveTextContent('SKAZ checks as soon as Terminal finishes.');
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'GET', path: '/kb/agents/opencode/sign-in' })));
    fake.world.signIns = { opencode: 'failed' };
    expect(await within(opencode).findByText('OpenCode stopped before it finished in Terminal. Try again.', {}, { timeout: 6000 })).toBeInTheDocument();
    expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/agents/opencode/check' }));
  }, 10_000);
});

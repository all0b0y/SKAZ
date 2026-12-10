import assert from 'node:assert/strict';
import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function isExactNativeCommand(value, command) {
  if (value === command) { return true; }
  const wrapper = /^\/(?:usr\/)?bin\/(?:bash|zsh|sh) -l?c (.+)$/u.exec(value ?? '')?.[1];
  return wrapper === JSON.stringify(command) || wrapper === `'${command}'`;
}

function approvedState(profile, threadId, command) {
  const database = new DatabaseSync(join(profile, 'bb', 'bb.db'), { readOnly: true, timeout: 1000 });
  try {
    const candidates = database.prepare(`SELECT data FROM events WHERE thread_id = ?
      AND type = 'system/interaction/lifecycle' ORDER BY sequence DESC LIMIT 40`).all(threadId);
    return candidates.map(({ data }) => JSON.parse(data).interaction).find((interaction) =>
      interaction.payload?.kind === 'approval' && interaction.payload.subject?.kind === 'command'
        && isExactNativeCommand(interaction.payload.subject.command, command));
  } finally { database.close(); }
}

export async function assertNativeDeny(page, profile, threadId, eventually) {
  assert.match(profile, /^\/private\/tmp\/skaz-bb-product-[A-Za-z0-9]+\/user-data$/u);
  const sibling = join(profile, 'Documents', 'Native approval fixture');
  await mkdir(sibling, { recursive: true, mode: 0o700 });
  const marker = join(sibling, 'skaz-ui-explicit-deny.marker');
  const command = `/usr/bin/touch "${marker}"`;
  const missing = () => assert.rejects(access(marker), { code: 'ENOENT' });
  await missing();
  const chat = page.getByRole('region', { name: 'Chat', exact: true });
  const picker = chat.getByRole('button', { name: /^Agent and model:/u });
  await picker.click();
  await page.getByRole('searchbox', { name: 'Search models' }).fill('GPT-6.2-Sol');
  await page.locator('[data-model="gpt-6.2-sol"]').getByRole('menuitemradio').click();
  await page.getByRole('searchbox', { name: 'Search models' }).waitFor({ state: 'hidden' });
  await chat.getByRole('textbox', { name: 'Message', exact: true }).fill(
    `Request native approval using the shell tool with sandbox_permissions=require_escalated for exactly this harmless command: ${command}\n` +
    'The target is a disposable test fixture outside the current Agent Workspace. Ask before execution even if the default sandbox could write there. ' +
    'If native approval is denied or unavailable, stop. Do not run this command without approval, retry, or use another tool.',
  );
  await chat.getByRole('button', { name: 'Send', exact: true }).click();
  const card = chat.getByRole('article', { name: 'Run command', exact: true });
  await eventually(async () => {
    if (await card.isVisible() && isExactNativeCommand(await card.locator('pre').textContent(), command)) { return true; }
    const alert = chat.getByRole('alert').last();
    if (await alert.isVisible()) { throw new Error(`Native approval Send failed: ${await alert.textContent()}`); }
    return false;
  }, 'the renderer command approval', 60_000);
  const pending = await eventually(() => {
    const interaction = approvedState(profile, threadId, command);
    return interaction?.status === 'pending' ? interaction : null;
  }, 'the exact native approval request', 5000);
  await missing();
  await card.getByRole('button', { name: 'Deny', exact: true }).click();
  await eventually(() => {
    const interaction = approvedState(profile, threadId, command);
    return interaction?.id === pending.id && interaction.status === 'resolved' && interaction.resolution?.decision === 'deny';
  }, 'native Deny resolution in the original interaction', 10_000);
  await card.waitFor({ state: 'hidden' });
  await missing();
  return { rendererDeny: true, nativeResolution: 'deny', markerAbsent: true };
}

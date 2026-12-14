import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb, storedPrefs } from '../test/renderKb';
import { unconfiguredWorld, baseWorld, without } from '../test/fakeBridge';
import { ROWS, searchRows } from './schema';

const openWithShortcut = async () => {
  fireEvent.keyDown(window, { key: ',', metaKey: true });
  return screen.findByRole('region', { name: 'Settings' });
};

describe('Settings window', () => {
  it('[feature:settings.general] previews both themes and saves changes to the daily card allowance', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb();
    const dialog = within(await openWithShortcut());
    await user.click(dialog.getByRole('button', { name: 'Appearance' }));
    const base = within(dialog.getByRole('radiogroup', { name: 'Base' }));
    const paper = base.getByRole('radio', { name: 'Paper' });
    expect(paper.querySelector('.set-sw__c')).toHaveAttribute('data-base', 'paper');
    await user.click(paper);
    expect(storedPrefs()).toMatchObject({ base: 'paper' });
    await user.click(dialog.getByRole('button', { name: /^Wiki/ }));
    const field = await dialog.findByRole('spinbutton', { name: 'New cards per day' });
    await waitFor(() => expect(field).toHaveValue(20));
    await user.click(dialog.getByRole('button', { name: 'Fewer' }));
    await waitFor(() => expect(fake.world.studyNewPerDay).toBe(15));
    await user.click(dialog.getByRole('button', { name: 'More' }));
    await waitFor(() => expect(fake.world.studyNewPerDay).toBe(20));
  });

  it('⌘, and the gear open it; groups and sections follow the agreed structure', async () => {
    const user = userEvent.setup();
    renderKb();
    await screen.findByRole('navigation', { name: 'Sections' });
    const dialog = await openWithShortcut();
    const nav = within(dialog).getByRole('navigation', { name: 'Settings sections' });
    expect(within(nav).getByRole('heading', { level: 2, name: 'Settings' })).toBeVisible();
    expect(within(nav).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Connections', 'Work', 'App']);
    expect(within(nav).getAllByRole('button').map((b) => b.textContent)).toEqual([
      // 0.3.1 H3 (variant B): Tools in Work, after Wiki; N6: Me («Я») after Tools; N7: Search last.
      'Agents & models', 'On this computer', 'Defaults', 'Recording & speech', 'Wiki', 'Tools', 'ME Graph', 'Storage', 'Privacy', 'Appearance', 'Language', 'Window', 'About', 'Search',
    ]);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Settings' })).not.toBeInTheDocument());
    const gear = screen.getByRole('button', { name: /^Settings/ });
    await user.click(gear);
    expect(await screen.findByRole('region', { name: 'Settings' })).toBeInTheDocument();
  });

  it('search finds rows across sections and switching section clears it', async () => {
    const user = userEvent.setup();
    renderKb();
    const dialog = await openWithShortcut();
    const search = within(dialog).getByRole('searchbox', { name: 'Find a setting' });
    await waitFor(() => expect(search).toHaveFocus());
    await user.type(search, 'dark');
    expect(within(dialog).getByRole('heading', { name: 'Search' })).toBeInTheDocument();
    expect(within(dialog).getByRole('region', { name: 'Appearance' })).toBeInTheDocument();
    expect(within(dialog).getByRole('group', {name:'Theme'})).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, 'zzzz');
    expect(within(dialog).getByText('No settings match “zzzz”.')).toBeInTheDocument();
    // Escape in the search clears it first; the window stays open.
    await user.keyboard('{Escape}');
    expect(search).toHaveValue('');
    expect(screen.getByRole('region', { name: 'Settings' })).toBeInTheDocument();
    await user.type(search, 'storage');
    await user.click(within(within(dialog).getByRole('navigation',{name:'Settings sections'})).getAllByRole('button', { name: /Storage/ })[0]!);
    expect(search).toHaveValue('');
    expect(within(dialog).getByRole('heading', { name: 'Storage', level: 1 })).toBeInTheDocument();
  });

  it('the search table covers every row and matches synonyms', () => {
    expect(new Set(ROWS.map((r) => r.id)).size).toBe(ROWS.length);
    expect(searchRows('obsidian').map((r) => r.id)).toEqual(['obsidian']);
    expect(searchRows('soniox').map((r) => r.section)).toEqual(expect.arrayContaining(['conn', 'privacy']));
    expect(searchRows('')).toEqual([]);
  });

  it('Storage shows the real library root; Appearance changes theme and text size for real', async () => {
    const user = userEvent.setup();
    renderKb();
    const dialog = await openWithShortcut();
    await user.click(within(dialog).getByRole('button', { name: 'Storage' }));
    const folderRow = within(dialog).getByRole('group', { name: 'Folder' });
    expect(await within(folderRow).findByText('/Users/me/Documents/SKAZ')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Appearance' }));
    await user.click(within(dialog).getByRole('radio', { name: 'Dark' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    const globalSize = within(within(dialog).getByRole('group', { name: 'Text size' }));
    await user.click(globalSize.getByRole('radio', { name: 'Large' }));
    expect(document.documentElement.dataset.textSize).toBe('l');
    expect(storedPrefs()).toMatchObject({ theme: 'dark', textSize: 'l' });
    await user.click(within(dialog).getByRole('radio', { name: 'System' }));
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it('sets the chat text independently of the interface and restores both from the persisted profile', async () => {
    const user = userEvent.setup();
    const app = renderKb();
    const dialog = await openWithShortcut();
    await user.click(within(dialog).getByRole('button', { name: 'Appearance' }));
    const chatSize = within(within(dialog).getByRole('group', { name: 'Chat text size' }));
    const globalSize = within(within(dialog).getByRole('group', { name: 'Text size' }));
    await user.click(chatSize.getByRole('radio', { name: 'Large' }));
    expect(globalSize.getByRole('radio', { name: 'Medium' })).toBeChecked();
    expect(storedPrefs()).toMatchObject({ chatTextSize: 'l', textSize: 'm' });
    await user.click(globalSize.getByRole('radio', { name: 'Small' }));
    expect(chatSize.getByRole('radio', { name: 'Large' })).toBeChecked();
    const saved = storedPrefs();
    app.unmount();
    renderKb({ prefs: saved });
    expect((await screen.findByRole('region', { name: 'Chat' }))).toHaveAttribute('data-chat-text-size', 'l');
    expect(document.documentElement.dataset.textSize).toBe('s');
  });

  it('without the package-2 backend, live rows say they couldn’t read — no dummy controls; rows with no route say "Not connected yet"', async () => {
    const user = userEvent.setup();
    renderKb({ world: without(baseWorld()) });
    const dialog = await openWithShortcut();
    await user.click(within(dialog).getByRole('button', { name: 'Defaults' }));
    // The wiki/decision/recognition-check reads fail on this backend: each says so with a retry
    // instead of a fake choice (B20: the recognition check has its route now, so no "Not connected yet").
    await waitFor(() => expect(within(dialog).getAllByText(/Couldn’t read/).length).toBeGreaterThanOrEqual(3));
    expect(within(dialog).queryAllByText('Not connected yet')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Wiki' }));
    await waitFor(() => expect(within(dialog).getAllByText(/Couldn’t read/).length).toBeGreaterThanOrEqual(4));
    expect(within(dialog).queryAllByRole('switch')).toHaveLength(0);
  });

  it('a library problem flags the gear and Storage in the section picker and opens its banner', async () => {
    const user = userEvent.setup();
    renderKb({ world: unconfiguredWorld() });
    const gear = await screen.findByRole('button', { name: /^Settings/ });
    await waitFor(() => expect(gear.querySelector('.kb-wait')).toBeInTheDocument());
    await user.click(gear);
    const dialog = await screen.findByRole('region', { name: 'Settings' });
    // The gear opens the section with the problem.
    expect(within(dialog).getByRole('heading', { name: 'Storage', level: 1 })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Storage' })).toHaveAttribute('aria-current', 'true');
    const picker = within(dialog).getByRole('combobox', { name: 'Settings section' });
    expect(within(picker).getByRole('option', { name: 'Storage · needs attention', selected: true })).toBeInTheDocument();
    expect(within(dialog).getByRole('status')).toHaveTextContent('The library isn’t connected.');
  });
});

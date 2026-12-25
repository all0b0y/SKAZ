import type { Page } from 'playwright';
import { studyTest as test, expect } from './fixture';
import { installExploreChats, seedCalls, seedNight, seedSearch } from './exploreChat';
import { openFoundByChats } from './navigate';
import { CHANNELS } from '../../electron/channels';
import type { BridgeRequest, KbFindings, KbTopicPage, KbTopics } from '../src/types';

declare global {
  var paperExploreWrites: Array<string>;
  var releaseExplorePage: () => void;
}

const topics = (page: Page) => page.locator('.sd-list .x-tr');
const topic = (page: Page, title: string) => topics(page).filter({ hasText: title });
/** The seeded library has two searches with a topic each, and three papers that a chat found. */
async function openExplore(page: Page) {
  await page.locator('[data-rail=explore]').click();
  await expect(topics(page)).toHaveCount(2);
  await expect(page.locator('.x-hero')).toBeVisible();
}
async function openTopic(page: Page, title: string) {
  await topic(page, title).click();
  await expect(page.locator('.tp')).toBeVisible();
}
async function openOutside(page: Page) {
  await openFoundByChats(page);
  await expect(page.locator('.x-row')).toHaveCount(3);
}
async function choose(page: Page, action: string) {
  await page.locator('.tp-bar').getByRole('button', { name: 'More' }).click();
  await page.getByRole('menu', { name: 'Topic actions' }).getByRole('menuitem', { name: action, exact: true }).click();
}
const read = <T, >(page: Page, path: string) => page.evaluate(async where => {
  const reply = await window.skaz.request<T>({ method: 'GET', path: where });
  if (!reply.ok) {throw new Error(reply.detail);}
  return reply.data;
}, path);
const pageOf = async (page: Page, title: string) => {
  const { items } = await read<KbTopics>(page, '/kb/explore/topics');
  const found = items.find(item => item.title === title);
  if (!found) {throw new Error('No topic called ' + title);}
  return read<KbTopicPage>(page, '/kb/explore/topics/' + found.id);
};

test('the entrance shows the agent, its topics and the numbers, and a topic opens at its papers', async ({ page }) => {
  await openExplore(page);
  await expect(page.locator('.x-bn')).toContainText('2 new papers in 2 topics', { useInnerText: true });
  await expect(page.locator('.x-yc button.x-dot')).toHaveCount(2);
  await expect(topic(page, 'Blue light').locator('.due')).toHaveText('1');
  await openTopic(page, 'Blue light');
  await expect(page.locator('.tb-crumb')).toContainText('Blue light');
  await expect(page.locator('.x-main')).toContainText('Observing Blue light');
  await expect(page.locator('.x-main')).toContainText('Field notes about Blue light.');
  // Seen papers stop being new, and the topic keeps its place under the pointer.
  await expect(topic(page, 'Blue light').locator('.due')).toHaveCount(0);
  await expect.poll(async () => (await pageOf(page, 'Blue light')).topic.counts).toMatchObject({ new: 0, seen: 1 });
  await page.locator('.x-back').click();
  await expect(page.locator('.x-hero')).toBeVisible();
  // A dot of the chart opens the paper itself.
  await page.locator('.x-yc button.x-dot[aria-label="Observing Leaf shape"]').click();
  await expect(page.locator('.tp-pane h2')).toHaveText('Observing Leaf shape');
});

test('a paper opens beside the conversation, prepares a question, is set aside and comes back', async ({ page }) => {
  await openExplore(page);
  await openTopic(page, 'Blue light');
  await page.locator('.x-main__t').click();
  const pane = page.locator('.tp-pane');
  await expect(pane.locator('h2')).toHaveText('Observing Blue light');
  await expect(pane.locator('[data-act=x-external]')).toContainText('doi.org');
  await pane.locator('[data-act=x-ask]').first().click();
  const field = page.locator('.tp-chat textarea.cmp__field');
  await expect(field).toHaveValue(/Observing Blue light/);
  // A question is never sent for the user.
  await expect(page.locator('.tp-chat .turn')).toHaveCount(0);
  await field.fill('');
  await pane.locator('[data-act=x-skip]').click();
  await expect(page.locator('.toast')).toContainText('Set aside');
  await expect(page.locator('.x-main')).toHaveCount(0);
  await expect(page.locator('.x-find')).toContainText('You decided about every paper');
  await page.locator('.toast').getByText('Undo').click();
  await expect(page.locator('.x-main')).toContainText('Observing Blue light');
  await page.locator('.x-main p').click();
  await page.keyboard.press('Escape');
  await expect(pane).toHaveCount(0);
});

test('a search without OpenAlex says so and leads to the field for the key', async ({ page, dir }) => {
  await seedSearch(dir, 'arxiv');
  await openExplore(page);
  await openTopic(page, 'Blue light');
  const card = page.locator('.x-find').filter({ hasText: 'light in the evening' });
  await expect(card.locator('.x-main__t')).toHaveText('Evening lamps and sleep onset');
  await expect(card.locator('[data-note=arxiv]')).toContainText('this is from arXiv only');
  await card.getByRole('button', { name: 'Steps of the search' }).click();
  await expect(card.locator('.x-rounds')).toContainText('OpenAlex did not answer');
  await page.screenshot({ path: '.dev/r059/arxiv-only.png' });
  await card.getByRole('button', { name: 'Add a free key' }).click();
  const row = page.locator('[data-row=openalex-key], #set-openalex-key').first();
  await expect(row.getByLabel('OpenAlex key', { exact: true })).toBeVisible();
  // Science search was not allowed here, so the invented key is kept without asking OpenAlex about it.
  await row.getByLabel('OpenAlex key', { exact: true }).fill('invented-key');
  await row.getByRole('button', { name: 'Check' }).click();
  await expect(row).toContainText('Saved');
  await expect(page.locator('body')).not.toContainText('invented-key');
  await page.screenshot({ path: '.dev/r059/openalex-key.png' });
  await row.getByRole('button', { name: 'Remove' }).click();
  await expect(row.getByLabel('OpenAlex key', { exact: true })).toHaveValue('');
  await expect(row.getByRole('link', { name: 'Get a free key' })).toBeVisible();
});

test('a search shows four papers, folds what repeats and brings the next ones on request', async ({ page, dir }) => {
  await seedSearch(dir, 'found');
  await openExplore(page);
  await openTopic(page, 'Blue light');
  const card = page.locator('.x-find').filter({ hasText: 'light in the evening' });
  await expect(card).toHaveCount(1);
  await expect(card.locator('.x-main__t')).toHaveText('Evening lamps and sleep onset');
  await expect(card.locator('.x-main')).toContainText('Exactly on your question. New compared with your wiki.');
  await expect(card.locator('.x-px > .x-near > li')).toHaveCount(3);
  // A long name ends inside the card and stays on one line.
  const row = await card.locator('.x-same summary').boundingBox();
  const frame = await card.locator('.x-main').boundingBox();
  expect(row && frame && row.x + row.width <= frame.x + frame.width && row.height < 32).toBe(true);
  await card.locator('.x-same summary').click();
  await expect(card.locator('.x-same')).toContainText('One more about the same: Lamps in the evening delay sleep');
  await expect(card.locator('.x-same').getByRole('button', { name: 'Add' })).toBeVisible();
  await card.getByRole('button', { name: 'Steps of the search' }).click();
  await expect(card.locator('.x-words')).toContainText('blue light glasses');
  await expect(card.locator('.x-rounds')).toContainText('arXiv did not answer');
  await page.screenshot({ path: '.dev/r059/found.png' });
  // The next papers wait in the library: nothing leaves the computer, so nothing is asked.
  await expect(card.locator('.x-next')).toContainText('3 more wait');
  await page.locator('[data-act=x-next]').click();
  const later = page.locator('.x-find').filter({ hasText: 'More about «light in the evening»' });
  await expect(later.locator('.x-main__t')).toHaveText('Light at work');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.screenshot({ path: '.dev/r059/next.png' });
  // Now the search has to go wider, and that needs the catalogues.
  await page.locator('[data-act=x-next]').getByText('Search wider').click();
  await expect(page.getByRole('dialog')).toContainText('Look for more papers');
  await page.getByRole('dialog').getByText('Cancel').click();
});

test('papers that piled up are sorted in one go, and Undo brings them back', async ({ page, dir }) => {
  await seedSearch(dir, 'piled');
  await openExplore(page);
  await openTopic(page, 'Blue light');
  const offer = page.locator('.x-offer');
  await expect(offer).toContainText('papers wait for your decision');
  await page.screenshot({ path: '.dev/r060/offer.png' });
  await offer.getByText('Sort papers').click();
  const pane = page.locator('.tp-pane');
  await expect(pane.locator('h2')).toContainText('wait for you');
  const all = await pane.locator('.x-sort > li').count();
  expect(all).toBeGreaterThan(15);
  await expect(pane).toContainText('It measures sleep after lamps.');
  // The user leaves everything for later but two papers.
  for (const [n, choice] of (await pane.locator('.x-sort > li').evaluateAll(rows => rows.map(row => row.getAttribute('data-choice')))).entries()) {
    if (choice !== 'later') {await pane.locator('.x-sort > li').nth(n).getByText('Later').click();}
  }
  await expect(pane.getByRole('button', { name: 'Nothing is marked' })).toBeDisabled();
  const first = pane.locator('.x-sort > li').filter({ hasText: 'Evening lamps and sleep onset' });
  await first.getByText('Remove').click();
  await pane.locator('.x-sort > li').filter({ hasText: 'Light at work' }).getByText('Remove').click();
  // Reading a paper and closing it leads back to the marks.
  await first.locator('.t').click();
  await expect(page.locator('.tp-pane h2')).toHaveText('Evening lamps and sleep onset');
  await page.getByRole('button', { name: 'Close the paper' }).click();
  await expect(pane.locator('.x-sort li[data-choice=remove]')).toHaveCount(2);
  await page.screenshot({ path: '.dev/r060/sort.png' });
  await pane.getByText('Remove 2').click();
  await expect(pane).toHaveCount(0);
  const step = page.locator('.x-act').filter({ hasText: 'Sorted: 2 removed from the topic' });
  await expect(step).toBeVisible();
  // What was left for later is not offered again at once.
  await expect(offer).toHaveCount(0);
  await expect.poll(async () => (await pageOf(page, 'Blue light')).aside?.length).toBe(2);

  await page.locator('.tp-bar').getByText('Dossier').click();
  await pane.locator('.x-aside > summary').click();
  await expect(pane.locator('.x-trace li')).toHaveCount(2);
  const trace = pane.locator('.x-trace li').filter({ hasText: 'Evening lamps and sleep onset' });
  await expect(trace).toContainText('Seen in the field: evening lamps and sleep onset.');
  await expect(trace).toContainText('Why: Another waiting paper already says this.');
  await trace.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '.dev/r060/trace.png' });
  await trace.getByText('Bring back').click();
  await expect(pane.locator('.x-trace li')).toHaveCount(1);
  await step.getByText('Undo').click();
  await expect(page.locator('.x-act--off')).toContainText('undone');
  await expect.poll(async () => (await pageOf(page, 'Blue light')).aside?.length).toBe(0);
});

test('a watched topic says so, tells what a check brought and stops at a click', async ({ page, dir }) => {
  await seedSearch(dir, 'watched');
  await openExplore(page);
  const news = page.locator('.x-start .x-rep');
  await expect(news).toContainText('New papers in 1 watched topic');
  await expect(news.locator('.x-near > li')).toHaveCount(4);
  await news.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '.dev/r060/report.png' });
  await news.locator('.x-rep__h').click();
  await expect(page.locator('.x-find').filter({ hasText: 'New while watching' })).toHaveCount(1);
  const chip = page.locator('[data-act=x-watch]');
  await expect(chip).toHaveText('Weekly');
  await chip.click();
  const settings = page.getByRole('dialog', { name: 'Watching for new papers' });
  await expect(settings).toContainText('Next check');
  await settings.getByText('Daily').click();
  await expect(settings.getByText('Daily')).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: '.dev/r060/watch.png' });
  await settings.getByText('Stop watching').click();
  await expect(chip).toHaveCount(0);
  await expect.poll(async () => (await pageOf(page, 'Blue light')).topic.watch).toBeNull();
  // Beginning again asks the catalogues, so the user is asked first.
  await choose(page, 'Watch for new papers');
  await expect(page.getByRole('dialog')).toContainText('Watch «Blue light» for new papers');
  await page.getByRole('dialog').getByText('Cancel').click();
  await expect(chip).toHaveCount(0);
});

test('the field corrects a search while it works', async ({ page, dir }) => {
  await seedSearch(dir, 'working');
  await openExplore(page);
  await openTopic(page, 'Blue light');
  const card = page.locator('.x-find').filter({ hasText: 'light in the evening' });
  await expect(card.getByRole('status')).toHaveText('Keeping what is on topic · 4 of 8');
  await card.getByRole('button', { name: 'Steps of the search' }).click();
  await expect(card).toContainText('You can correct it while it works');
  await page.screenshot({ path: '.dev/r059/working.png' });
  const field = page.locator('.tp-chat textarea.cmp__field');
  const correct = page.locator('[data-act=x-correct]');
  await expect(correct).toHaveText('Correct the search');
  await field.fill('skip surveys');
  await correct.click();
  await expect(field).toHaveValue('');
  // It went to the search and not to the specialist. Without a model the search then waits, with the note in it.
  await expect(page.locator('.tp-chat .turn')).toHaveCount(0);
  const note = card.locator('.x-yn').filter({ hasText: 'Your note: skip surveys' });
  await expect(note).toBeVisible();
  await expect(correct).toHaveCount(0);
  await page.screenshot({ path: '.dev/r059/corrected.png' });
  await note.getByRole('button', { name: 'Undo' }).click();
  await expect(note).toHaveCount(0);
  expect((await pageOf(page, 'Blue light')).searches.map(search => search.notes)).toEqual([[], []]);
});

test('searches and imports start only after the user allows the catalogues', async ({ page }) => {
  await openExplore(page);
  const field = page.locator('.x-hero textarea.cmp__field');
  const dialog = page.getByRole('dialog');
  await field.fill('A new subject');
  await page.locator('[data-act=x-find]').click();
  await expect(dialog).toContainText('Search for «A new subject»');
  await dialog.getByText('Cancel').click();
  await expect(field).toHaveValue('A new subject');
  await field.fill('/find another subject');
  await field.press('Enter');
  await expect(dialog).toContainText('Search for «another subject»');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.locator('[data-act=x-try]').first().click();
  await expect(dialog).toContainText('Search for');
  await dialog.getByText('Cancel').click();
  await openTopic(page, 'Blue light');
  await page.locator('.x-main [data-act=x-add]').click();
  await expect(dialog).toContainText('Add «Observing Blue light» to Materials');
  await dialog.getByText('Cancel').click();
  await expect(topics(page)).toHaveCount(2);
  expect((await pageOf(page, 'Blue light')).searches).toHaveLength(1);
});

test('the user corrects the dossier line by line', async ({ page }) => {
  await openExplore(page);
  await openTopic(page, 'Blue light');
  await page.locator('.tp-bar').getByRole('button', { name: 'Dossier' }).click();
  const pane = page.locator('.tp-pane');
  await expect(pane).toContainText('Nothing is settled yet.');
  await pane.getByRole('button', { name: 'Edit' }).click();
  const known = pane.getByRole('region', { name: 'What we know' });
  await known.getByLabel('Add a line').fill('Blue light keeps people awake');
  await known.getByLabel('Add a line').press('Enter');
  const line = known.getByLabel('Line of the dossier');
  await expect(line).toHaveValue('Blue light keeps people awake');
  await line.fill('Blue light in the evening keeps people awake');
  await line.press('Enter');
  await expect(page.locator('.toast')).toContainText('Line changed');
  const notes = async () => (await pageOf(page, 'Blue light')).notes.map(note => [note.kind, note.text, note.author]);
  await expect.poll(notes).toEqual([['known', 'Blue light in the evening keeps people awake', 'user']]);
  await known.getByRole('button', { name: /^Remove/ }).click();
  await expect.poll(notes).toEqual([]);
  await page.locator('.toast').filter({ hasText: 'Line removed' }).getByText('Undo').click();
  await expect.poll(notes).toHaveLength(1);
  await pane.getByRole('button', { name: 'Done' }).click();
  await expect(known).toContainText('Blue light in the evening');
});

test('the dossier says what a night has tidied and takes it back', async ({ page, dir }) => {
  await seedNight(dir);
  await openExplore(page);
  await openTopic(page, 'Blue light');
  await page.locator('.tp-bar').getByRole('button', { name: 'Dossier' }).click();
  const pane = page.locator('.tp-pane'), night = pane.locator('.x-tidy');
  await expect(night).toHaveCount(1);
  await expect(night.locator('summary')).toHaveText('Tidied today: 1 repeat merged, 1 question answered');
  const known = pane.getByRole('region', { name: 'What we know' });
  await expect(known.getByRole('listitem')).toHaveCount(2);
  // The line that stays rests on the papers of both.
  await expect(known.getByRole('listitem').first().locator('.x-name')).toHaveCount(2);
  await expect(pane.getByRole('region', { name: 'Still unclear' })).toContainText('No open questions.');
  await night.locator('summary').click();
  await expect(night.getByRole('listitem')).toHaveText([/^Bright screens in the last hour move sleep\.Says the same as «Bright/, /^Do warm lamps.*Answered by «Warm lamps/]);
  await night.getByRole('button', { name: 'Undo the tidying' }).click();
  await expect(page.locator('.toast')).toContainText('Put back as it was.');
  await expect(night).toHaveCount(0);
  await expect(known.getByRole('listitem')).toHaveCount(3);
  await expect(pane.getByRole('region', { name: 'Still unclear' })).toContainText('Do warm lamps in the evening change sleep?');
});

test('a topic is renamed, pinned, archived with Undo, merged and deleted', async ({ page }) => {
  await openExplore(page);
  await openTopic(page, 'Leaf shape');
  await choose(page, 'Rename');
  const rename = page.getByRole('dialog', { name: 'Rename topic' });
  await rename.getByRole('textbox').fill('Leaves');
  await rename.getByRole('textbox').press('Enter');
  await expect(topic(page, 'Leaves')).toHaveCount(1);
  await choose(page, 'Pin');
  await expect(topics(page).first()).toContainText('Leaves');
  await choose(page, 'Archive');
  await expect(page.locator('.x-hero')).toBeVisible();
  await expect(page.locator('.x-fold summary')).toContainText('Archived');
  await page.locator('.toast').getByText('Undo').click();
  await expect(page.locator('.x-fold')).toHaveCount(0);

  await openTopic(page, 'Leaves');
  await choose(page, 'Merge into another topic');
  const merge = page.getByRole('dialog', { name: 'Merge «Leaves»' });
  await merge.getByRole('radio', { name: 'Blue light' }).click();
  await merge.getByRole('button', { name: 'Merge', exact: true }).click();
  await expect(topics(page)).toHaveCount(1);
  await expect(page.locator('.tb-crumb')).toContainText('Blue light');
  await expect(page.locator('.x-find')).toHaveCount(2);
  // The old name still finds the topic.
  expect((await pageOf(page, 'Blue light')).topic.past_titles).toContain('Leaves');

  await choose(page, 'Delete');
  const remove = page.getByRole('dialog', { name: 'Delete «Blue light»?' });
  await expect(remove).toContainText('Papers you added stay in Materials');
  await remove.getByRole('button', { name: 'Delete topic' }).click();
  await expect(topics(page)).toHaveCount(0);
  await expect(page.locator('.x-hero')).toContainText('Write what to look for');
  expect((await read<KbTopics>(page, '/kb/explore/topics')).items).toEqual([]);
});

test('the agent and a topic get their own characters and keep them', async ({ page }) => {
  await openExplore(page);
  await page.locator('.x-hero__f').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('group', { name: 'Shape' }).getByRole('button').nth(5).click();
  await dialog.getByRole('group', { name: 'Colour' }).getByRole('button').nth(2).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  const kept = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('ace')).map(key => localStorage.getItem(key)).join(' '));
  expect(await kept()).toMatch(/clover/);
  await openTopic(page, 'Blue light');
  await choose(page, 'Character');
  await dialog.getByRole('group', { name: 'Eyes' }).getByRole('button').nth(3).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await pageOf(page, 'Blue light')).topic.face.eyes).toBe('big');
});

test('a small character opens its own look, and the rest of its row still opens the topic', async ({ page }) => {
  await openExplore(page);
  const dialog = page.getByRole('dialog');
  const shape = async (n: number) => {
    await dialog.getByRole('group', { name: 'Shape' }).getByRole('button').nth(n).click();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
  };
  const face = async (title: string) => (await pageOf(page, title)).topic.face.shape;
  const other = await face('Leaf shape');
  await page.getByRole('button', { name: 'Change the character of «Blue light»' }).click();
  await expect(dialog).toContainText('Character of «Blue light»');
  await shape(5);
  await expect.poll(() => face('Blue light')).toBe('clover');
  // Nothing was opened, and the other topic kept its look.
  await expect(page.locator('.x-hero')).toBeVisible();
  expect(await face('Leaf shape')).toBe(other);
  const main = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('ace')).map(key => localStorage.getItem(key)).join(' '));
  const before = await main();
  await page.locator('.x-title').getByRole('button', { name: 'Change the character' }).click();
  await expect(dialog).toContainText('Your agent’s character');
  await shape(5);
  expect(await main()).toMatch(/clover/);
  expect(await main()).not.toBe(before);
  await page.locator('.sb-nav .fc-spot').click();
  await shape(3);
  expect(await main()).not.toMatch(/clover/);
  await openTopic(page, 'Blue light');
  await page.locator('.x-perch').getByRole('button').click();
  await expect(dialog).toContainText('Character of «Blue light»');
  await shape(2);
  await expect.poll(() => face('Blue light')).not.toBe('clover');
  // From another section the icon is only the way to Explore.
  await page.locator('[data-rail=wiki]').click();
  await expect(page.locator('.sb-nav .fc-spot')).toHaveCount(0);
});

const turnWith = (page: Page, text: string) => page.locator('.turn').filter({ hasText: text });
test('what the agent did stands under each message, is saved, undone and leads to the topic', async ({ app, page, dir }) => {
  const main = await installExploreChats(app, page);
  const start = Date.now() - 100_000;
  await seedCalls(dir, 'steps', main, start);
  await app.evaluate((_electron, at) => ['What about evenings?', 'And in the morning?', 'Pin it and look for more', 'Where did we stop?']
    .forEach((text, i) => globalThis.exploreChats.ask(text, at + i * 10_000)), start);
  await page.locator('[data-rail=explore]').click();
  const first = turnWith(page, 'What about evenings?');
  const card = first.locator('.x-call');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('Answered by a copy of Blue light. The copy is gone, the topic didn’t change.');
  await expect(card.getByRole('region', { name: 'From the papers' })).toContainText('Evening light moved sleep by 38 minutes.');
  await expect(card.getByRole('region', { name: 'SKAZ’s inference' })).toContainText('proves nothing');
  // Only the passage that was not found is marked, and an abstract is not passed off as the paper.
  await expect(card.getByText('SKAZ did not find this passage')).toHaveCount(1);
  await expect(card).toContainText('Read only as an abstract: «Observing Blue light»');
  await expect(card.locator('[data-act=x-discuss]')).toHaveText('Go to the topic');
  await expect(turnWith(page, 'And in the morning?').locator('[data-act=x-discuss]')).toHaveText('Question 3 in a row · go to the topic');

  const notes = async () => (await pageOf(page, 'Blue light')).notes.map(note => [note.kind, note.author]);
  expect(await notes()).toEqual([]);
  await card.locator('[data-act=x-save]').click();
  await expect(card).toContainText('In the dossier');
  expect(await notes()).toEqual([['saved', 'user']]);
  await card.locator('[data-act=x-undo]').click();
  await expect(card.locator('[data-act=x-save]')).toBeVisible();
  expect(await notes()).toEqual([]);

  const third = turnWith(page, 'Pin it and look for more');
  const pinned = third.locator('.x-act').filter({ hasText: 'Pinned «Leaf shape»' });
  await pinned.locator('[data-act=x-undo]').click();
  await expect(pinned).toContainText('undone');
  await expect(pinned.locator('[data-act=x-undo]')).toHaveCount(0);
  // The agent cannot open the catalogues by itself. Without the permission nothing starts.
  await third.locator('[data-act=x-allow]').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Search for «melatonin in the evening»');
  await dialog.getByText('Cancel').click();
  await expect(third.locator('[data-act=x-allow]')).toBeVisible();

  const search = third.locator('.x-call[data-kind=search]');
  await expect(search).toContainText('Created the topic «Leaf shape» and gave the task to its specialist');
  await expect(search.locator('[data-act=x-go]')).toHaveText('Discuss in the topic');

  const last = turnWith(page, 'Where did we stop?');
  await expect(last.getByRole('button', { name: 'Leaf shape' })).toBeVisible();
  await last.getByRole('button', { name: 'Go to «Blue light»' }).click();
  // The specialist gets the note and begins. It does not look like the user's own words.
  const note = page.locator('.tp-chat .x-note');
  await expect(note).toContainText('We stopped at evening light.');
  await expect(page.locator('.tp-chat .prompt-bubble')).toHaveCount(0);
  await expect(page.locator('.tp-chat .turn')).toHaveCount(1);
  await note.getByRole('button', { name: 'Correct the note' }).click();
  await note.getByLabel('Note for the specialist').fill('We stopped at mornings.');
  await note.getByLabel('Note for the specialist').press('Enter');
  await expect(note).toHaveCount(2);
  await expect(note.last()).toContainText('We stopped at mornings.');
  const said = await app.evaluate(() => globalThis.exploreChats.said);
  expect(said.map(one => one.text)).toEqual(['We stopped at evening light.', 'We stopped at mornings.']);
  expect(new Set(said.map(one => one.chatId)).size).toBe(1);
  expect(said[0]?.chatId).not.toBe(main);
  // Back at the agent the way is told, and nobody is moved a second time.
  await page.locator('.x-back').click();
  await expect(turnWith(page, 'Where did we stop?')).toContainText('Moved to the topic Blue light');
  await expect(page.locator('.tp')).toHaveCount(0);
  // Undo takes the search back, and the topic that began with it.
  await search.locator('[data-act=x-undo]').click();
  await expect(topics(page)).toHaveCount(1);
  await expect(third).toContainText('Search for «Leaf shape» · undone');
  await page.getByRole('button', { name: 'Clean window' }).click();
  await expect(page.locator('.x-hero')).toBeVisible();
  await expect(page.locator('.x-call')).toHaveCount(0);
  await expect(topics(page)).toHaveCount(1);
});

test('a search the specialist started stands under the message that asked for it and can be undone', async ({ app, page, dir }) => {
  await installExploreChats(app, page);
  await seedSearch(dir, 'found');
  await page.locator('[data-rail=explore]').click();
  await openTopic(page, 'Blue light');
  const field = page.locator('.tp-chat textarea.cmp__field');
  await field.fill('Find something about evenings');
  await field.press('Enter');
  const turn = turnWith(page, 'A reply to');
  await expect(turn).toHaveCount(1);
  const [said] = await app.evaluate(() => globalThis.exploreChats.said);
  await seedCalls(dir, 'own', said?.chatId ?? '', Date.now());
  await page.reload();
  await openExplore(page);
  await openTopic(page, 'Blue light');

  const [started, more] = [turn.locator('.x-act').nth(0), turn.locator('.x-act').nth(1)];
  await expect(started).toContainText('Started a search for «light in the evening»');
  await expect(more).toContainText('To search for more papers, SKAZ has to ask the paper catalogues.');
  // The search is over, so there is nothing left to take back from the correction.
  const corrected = turn.locator('.x-act').nth(2);
  await expect(corrected).toContainText('Corrected the search: skip surveys');
  await expect(corrected.locator('[data-act=x-undo]')).toHaveCount(0);
  // The search itself stands in the conversation, so the step has no card of its own.
  const card = page.locator('.x-find').filter({ hasText: 'light in the evening' });
  await expect(card).toHaveCount(1);
  await expect(turn.locator('.x-runc')).toHaveCount(0);
  await page.screenshot({ path: '.dev/r059/own.png' });
  await more.locator('[data-act=x-allow]').click();
  await expect(page.getByRole('dialog')).toContainText('Search for more papers');
  await page.getByRole('dialog').getByText('Cancel').click();

  await started.locator('[data-act=x-undo]').click();
  await expect(started).toContainText('Search for «light in the evening» · undone');
  await expect(card).toHaveCount(0);
  expect((await pageOf(page, 'Blue light')).searches).toHaveLength(1);
});

test('a copy answers while the agent waits, and the screen follows a move the user asked for', async ({ app, page, dir }) => {
  const main = await installExploreChats(app, page);
  await page.locator('[data-rail=explore]').click();
  await expect(page.locator('.x-hero')).toBeVisible();
  const start = Date.now();
  await seedCalls(dir, 'asking', main, start);
  await app.evaluate((_electron, at) => globalThis.exploreChats.ask('What about evenings?', at, 'mcp__skaz__skaz_ask_specialist'), start - 1000);
  const card = page.locator('.x-call[data-kind=ask]');
  await expect(card).toContainText('A copy of Blue light is reading the papers of the topic…');
  // The agent has not moved on yet: the answer of the copy is shown as soon as it is there.
  await seedCalls(dir, 'answered', main, start);
  await expect(card).toContainText('Evening light moved sleep by 38 minutes.');
  await seedCalls(dir, 'go', main, Date.now());
  await app.evaluate(() => {
    globalThis.exploreChats.step('mcp__skaz__skaz_open_topic', 'done');
    globalThis.exploreChats.finish('Its specialist goes on there.');
  });
  await expect(page.locator('.tp-chat .x-note')).toContainText('Begin with evening light.');
  await expect.poll(() => app.evaluate(() => globalThis.exploreChats.said.map(one => one.text))).toEqual(['Begin with evening light.']);
});

test('a question from the left menu goes to the agent, twice when it is asked twice', async ({ app, page }) => {
  const main = await installExploreChats(app, page);
  for (const times of [1, 2]) {
    await page.locator('[data-rail=wiki]').click();
    await page.getByRole('textbox', { name: 'Ask Explore' }).fill('Where did we stop?');
    await page.getByRole('textbox', { name: 'Ask Explore' }).press('Enter');
    await expect(page.locator('.prompt-bubble')).toHaveCount(times);
    await expect.poll(() => app.evaluate(() => globalThis.exploreChats.said)).toEqual(Array.from({ length: times }, () => ({ chatId: main, text: 'Where did we stop?' })));
  }
});

test('with the panel folded the topics open from the top bar, and a narrow window shows one side at a time', async ({ page }) => {
  await openExplore(page);
  const button = page.locator('.x-folded');
  await expect(button).toBeHidden();
  await page.locator('[data-act=side-toggle]').click();
  await button.click();
  const list = page.getByRole('dialog', { name: 'Topics' });
  await expect(list.locator('.x-tr')).toHaveCount(2);
  await list.locator('.x-tr').filter({ hasText: 'Blue light' }).click();
  await expect(list).toHaveCount(0);
  await expect(page.locator('.x-main')).toContainText('Observing Blue light');
  // There is room for both now, so the paper to start with is already open. In a narrow window it covers the conversation.
  await expect(page.locator('.tp-pane h2')).toHaveText('Observing Blue light');
  await page.setViewportSize({ width: 820, height: 700 });
  const width = (part: string) => page.locator(part).evaluate(el => el.getBoundingClientRect().width);
  expect(await width('.tp-pane')).toBeCloseTo(await width('.tp-in'), -1);
  await page.getByRole('button', { name: 'Close the paper' }).click();
  await expect(page.locator('.tp-pane')).toHaveCount(0);
  await expect(page.locator('.tp-chat textarea.cmp__field')).toBeVisible();
});

test('papers found by chats are moved through, set aside and restored from the keyboard', async ({ page }) => {
  await openOutside(page);
  const rows = page.locator('.x-row');
  await expect(page.locator('.x-grp__h')).toContainText('Because a chat searched the web');
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await expect(rows.nth(1)).toHaveClass(/is-open/);
  await page.keyboard.press('k');
  await expect(rows.first()).toHaveClass(/is-open/);
  await page.keyboard.press('x');
  await expect(rows).toHaveCount(2);
  await expect(page.getByText('Hidden across Explore', { exact: true })).toBeVisible();
  await page.getByText('Undo', { exact: true }).click();
  await expect(rows).toHaveCount(3);
  await page.locator('[data-act=x-add]').first().click();
  await page.getByRole('dialog').getByText('Cancel').click();
  const main = page.locator('.x-row__main');
  await main.first().click({ modifiers: ['ControlOrMeta'] });
  await main.nth(1).click({ modifiers: ['Shift'] });
  const actions = page.getByRole('toolbar', { name: 'Selection actions' });
  await expect(actions).toContainText('2 selected');
  await actions.getByLabel('Clear selection').click();
  await page.locator('.x-grp[data-g=chat] .x-a').click();
  await expect(page.locator('[data-rail=chats]')).toHaveAttribute('aria-current', 'page');
});

test('Select all follows the cursors without mounting rows and changes only what chats found', async ({app,page}) => {
  // Repeat the disposable library's own findings through the isolated IPC boundary.
  const source = await page.evaluate(async () => {
    const result = await window.skaz.request<KbFindings>({method:'GET',path:'/kb/explore/findings'});
    if (!result.ok) {throw new Error(result.detail);}
    return result.data;
  });
  await app.evaluate(({ipcMain}, {source,channel}) => {
    const templates = source.groups.flatMap(group => group.findings);
    const search = templates.find(f => f.origin.kind === 'search');
    const chat = templates.find(f => f.origin.kind === 'chat');
    const group = source.groups[0];
    if (!search || !chat || !group) {throw new Error('Missing study findings.');}
    // Two of three papers belong to a chat and wait here. The third belongs to a topic.
    const findings = Array.from({length:90}, (_,i) => {
      const item = i % 3 === 2 ? search : chat;
      return {...item, id:'f'+i, work:{...item.work,id:'w'+(i === 87 ? 0 : i),title:'Finding '+i},
        material_id:i === 88 ? 'already-added' : null};
    });
    const hidden = new Set(['w89']);
    const writes: Array<string> = [];
    Object.assign(globalThis, {paperExploreWrites:writes});
    let incomplete = true;
    let pause = true;
    const accepted = {ok:true,status:200};
    const success = (data:unknown) => ({...accepted,data});
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event, input:BridgeRequest) => {
      if (input.path === '/kb/explore/findings') {
        const start = Number(input.query?.cursor ?? 0);
        const end = start + Number(input.query?.limit);
        const active = findings.filter(f => !f.material_id && !hidden.has(f.work.id));
        const chatCount = active.filter(f => f.origin.kind === 'chat').length;
        const batch = findings.slice(start,end).map(f => hidden.has(f.work.id) ? {...f,state:'dismissed'} : f);
        if (start && incomplete) {
          incomplete = false;
          return success({...source,groups:[],next_cursor:String(end)});
        }
        const reply = success({...source,groups:[{...group,findings:batch}],next_cursor:end < findings.length ? String(end) : null,
          origin_counts:{all:active.length,chat:chatCount,search:active.length-chatCount,library:0,wiki_gap:0}});
        if (start && pause) {
          pause = false;
          return new Promise(resolve => {
            Object.assign(globalThis, {releaseExplorePage:() => resolve(reply)});
          });
        }
        return reply;
      }
      const match = input.path.match(/^\/kb\/explore\/findings\/(f\d+)\/(dismiss|restore)$/);
      if (input.method === 'POST' && match) {
        const item = findings.find(f => f.id === match[1]);
        if (!item) {throw new Error('Unknown finding');}
        writes.push(match[2] + ':' + item.work.id);
        if (match[2] === 'dismiss') {hidden.add(item.work.id);} else {hidden.delete(item.work.id);}
        return success(item);
      }
      if (input.path === '/kb/settings/science') {return success({enabled:false});}
      if (input.path === '/kb/explore/topics') {return success({items:[]});}
      if (input.path === '/kb/explore/overview') {return success({papers:[],funnel:[]});}
      if (input.path === '/kb/explore/map') {return success({worth_closing:[]});}
      if (input.path === '/kb/paper/mentions') {return success({chats:[],pages:[]});}
      if (input.path === '/kb/paper/explore/searches') {return success({items:[],next_id:null});}
      if (input.path === '/kb/materials/by-publication') {return success({materials:[],unknown_date:[],unknown_count:0,next_cursor:null});}
      return {ok:false,status:404,detail:'Outside the offline Explore selection fixture'};
    });
  }, {source,channel:CHANNELS.request});
  const writes = () => app.evaluate(() => globalThis.paperExploreWrites);
  const rows = page.locator('.x-row__main');
  const actions = page.getByRole('toolbar', {name:'Selection actions'});
  const place = page.locator('.sd-list').getByRole('button', {name:'Found by chats'});
  await openFoundByChats(page);
  await expect(rows).toHaveCount(24);
  await rows.first().press('ControlOrMeta+a');
  await expect(page.locator('.toast')).toContainText('Could not load all findings');
  await expect(actions).toHaveCount(0);
  expect(await writes()).toEqual([]);
  // Hold a continuation until after Escape. Delete must not fall through
  // to a one-row dismissal while the selection is incomplete.
  await rows.first().press('ControlOrMeta+a');
  await expect.poll(() => app.evaluate(() => 'releaseExplorePage' in globalThis)).toBe(true);
  await page.keyboard.press('Delete');
  await expect(page.locator('.toast')).toContainText('Wait for the selection to finish');
  await page.keyboard.press('Escape');
  await app.evaluate(() => globalThis.releaseExplorePage());
  await expect(actions).toHaveCount(0);
  expect(await writes()).toEqual([]);
  await rows.first().press('ControlOrMeta+a');
  await expect(actions).toContainText('59 selected');
  await expect(rows).toHaveCount(24);
  await expect(page.locator('.x-row[data-id=f87]')).toHaveCount(0);
  await actions.getByText('Add', {exact:true}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Finding 87');
  await expect(dialog).not.toContainText('Finding 86');
  await dialog.getByText('Cancel').click();
  expect(await writes()).toEqual([]);
  await actions.getByText('Not now').click();
  await expect(place).toHaveAttribute('aria-current','true');
  await expect(rows).toHaveCount(0);
  const works = Array.from({length:87}, (_,i) => i).filter(i => i % 3 !== 2).map(i => 'w'+i);
  expect((await writes()).sort()).toEqual(works.map(id => 'dismiss:'+id).sort());
  await page.getByText('Undo', {exact:true}).click();
  await expect(place).toContainText('59');
  await expect(rows.first()).toBeVisible();
  expect((await writes()).sort()).toEqual(works.flatMap(id => ['dismiss:'+id,'restore:'+id]).sort());

  // Page two must remain mounted while another row is hidden and restored.
  await rows.nth(23).scrollIntoViewIfNeeded();
  const active = page.locator('.x-row[data-id=f52]');
  await active.locator('.x-row__main').click();
  const original = await active.evaluateHandle(element => element);
  const skip = page.locator('.x-row[data-id=f54] [data-act=x-skip]');
  await skip.evaluate(el => el.scrollIntoView({block:'center',behavior:'instant'}));
  await expect(skip).toBeInViewport();
  const scroll = () => page.locator('.x-pg').evaluate(el => el.closest('.pg')?.scrollTop ?? 0);
  const top = await scroll();
  expect(top).toBeGreaterThan(0);
  await skip.click();
  await expect(place).toContainText('58');
  await page.getByText('Undo', {exact:true}).last().click();
  await expect(place).toContainText('59');
  await expect(active).toHaveClass(/is-open/);
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
  expect(await scroll()).toBeGreaterThanOrEqual(top - 80);
  await original.dispose();
});

test('ask opens a paper discussion', async ({ page }) => {
  await openOutside(page);
  await page.locator('.x-row__main').first().click();
  await page.locator('.x-row.is-open').getByText('Ask about it').click();
  await expect(page.locator('[data-rail=chats]')).toHaveAttribute('aria-current', 'page');
});

test('import receipts distinguish abstracts and links without contacting a publisher', async ({page,app}) => {
  await openOutside(page);
  // Real Explore rows and storage were loaded by the fixture. Simulate only the
  // service receipts in this disposable process, with external access disabled.
  await app.evaluate(({ipcMain}, request) => {
    ipcMain.removeHandler(request);
    const receipts = ['abstract_only','link_only','pdf'];
    ipcMain.handle(request, (_event, input:BridgeRequest) => {
      if (input.path === '/kb/settings/science' && input.method === 'GET') {
        return {ok:true,status:200,data:{enabled:true}};
      }
      if (input.method === 'POST' && /^\/kb\/explore\/findings\/[^/]+\/materials$/.test(input.path)) {
        return {ok:true,status:200,data:{material_id:'receipt',content:receipts.shift(),importing:false}};
      }
      if (input.path === '/kb/materials/by-publication') {
        return {ok:true,status:200,data:{materials:[],unknown_date:[],unknown_count:0,next_cursor:null}};
      }
      return {ok:false,status:404,detail:'Outside the offline receipt fixture'};
    });
  }, CHANNELS.request);
  for (const [i,label] of ['Added · abstract only','Added · link only','Added'].entries()) {
    const row = page.locator('.x-row').nth(i);
    await row.locator('[data-act=x-add]').click();
    await expect(row.locator('.x-row__acts')).toHaveText(label);
    await expect(page.locator('.toast')).toContainText('Open');
  }
});

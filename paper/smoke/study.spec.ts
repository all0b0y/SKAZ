import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { environment, python, root } from './desktop';
import { studyTest as test, expect } from './fixture';

test.beforeEach(async ({ page }) => {
  // The initial scan publishes its own shelf snapshot. Start selection from
  // the indexed collection so a refresh doesn't invalidate the cursor.
  await expect(page.locator('.kb-app')).toHaveAttribute('data-indexing','false');
  await page.locator('[data-rail=study]').click();
  await expect(page.locator('.sm-table')).toContainText('Garden cards');
});

test('overview, preview source chips, controls and archive', async ({ page }) => {
  await expect(page.locator('.s50w__d')).toHaveCount(7);
  await expect(page.locator('.sm-fc__c')).toHaveCount(14);
  await page.locator('.kb-titlebar').getByRole('button', { name: 'New', exact: true }).click();
  const dialog = page.locator('.w51nd');
  await expect(dialog.getByText('Make 20 cards')).toBeDisabled();
  await dialog.getByRole('radio', { name: 'Test' }).click();
  await expect(dialog.getByText('Make the test')).toBeDisabled();
  await expect(dialog.getByRole('radiogroup', { name: 'How many' })).toHaveCount(0);
  await expect(dialog.getByRole('radiogroup', { name: 'Kind' })).toHaveCount(0);
  await expect(dialog.getByLabel(/For the agent/)).toBeVisible();
  await dialog.getByRole('radio', { name: 'Cards' }).click();
  await dialog.getByRole('radio', { name: '10' }).click();
  await dialog.getByRole('radio', { name: 'Fill the gap' }).click();
  await dialog.getByRole('radio', { name: 'Both' }).click();
  await dialog.getByRole('radio', { name: 'As many as it needs' }).click();
  await dialog.getByRole('radio', { name: 'Question' }).click();
  const source = dialog.getByLabel('Add a source');
  await source.fill('Botany');
  await dialog.getByRole('option', { name: /Botany/ }).click();
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Botany notebook');
  await dialog.getByLabel('Name', { exact: true }).fill('Edited');
  await dialog.getByLabel('Remove Botany notebook').click();
  await source.fill('Field notes');
  await expect(dialog.getByRole('option', { name: /Field notes/ })).toBeVisible();
  await source.press('Enter');
  await expect(dialog.locator('.w51nd__chip')).toContainText('Field notes');
  await source.press('Backspace');
  await expect(dialog.getByText('Make the cards')).toBeDisabled();
  await dialog.getByText('Cancel').click();
  await page.locator('[data-act=w51-deck]').click();
  await dialog.getByLabel('Close').click();
  await page.locator('.sm-table').getByText('Archive cards').click();
  await page.getByText('Restore', { exact: true }).click();
  await expect(page.locator('.sm-table .is-arch')).toHaveCount(0);
  await page.locator('.sd-list').getByText('Overview').click();
  await page.locator('.sd-list').getByText('Garden cards').click();
  await expect(page.locator('.sm-cards li')).toHaveCount(6);
  await page.getByText('Review this deck').click();
  await page.getByLabel('Close review').click();
  await page.locator('.sm-table').getByText('Garden cards').click();
  await page.locator('.as-head').getByLabel('Close').click();
});

test('five cards, hints, grades, drag, completion and persisted schedule', async ({ page }) => {
  await page.getByText('Just 5 cards').click();
  const card = page.locator('.s50c--top');
  const current = page.locator('.s50r__n');
  await expect(current).toHaveText('1 / 5');
  await page.keyboard.press('h');
  await expect(card.locator('.s50c__hint')).toContainText('…');
  await page.keyboard.press('Space');
  await expect(page.locator('.rvw-g')).toHaveCount(4);
  await page.keyboard.press('1');
  await expect(current).toHaveText('2 / 5');
  await page.locator('[data-act=s50-hint]').click();
  await page.locator('[data-act=s50-flip]').click();
  await page.locator('.rvw-g[data-g=hard]').click();
  await expect(current).toHaveText('3 / 5');
  await card.click();
  await page.keyboard.press('3');
  await expect(current).toHaveText('4 / 5');
  await page.keyboard.press('Enter');
  await page.keyboard.press('4');
  await expect(current).toHaveText('5 / 5');
  await card.click();
  await expect(card).toHaveClass(/is-flipped/);
  const box = await card.boundingBox();
  if (!box) {throw new Error('Review card missing');}
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 150, y, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator('.s50c--done')).toContainText('1 will come round again');
  await page.locator('.s50c--done').getByText('Done').click();
  await expect(page.locator('.s50w__d.is-today')).toHaveClass(/is-on/);
  await page.locator('[data-act=sm-review]').first().click();
  await expect(page.locator('.s50r')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.s50r')).toHaveCount(0);
});

test('quiz handles choices, skipped answers, result, review and a real deck made from mistakes', async ({ page }) => {
  await page.locator('.sm-tests').getByText('Garden quiz').click();
  await page.getByRole('radio', { name: /Red/ }).click();
  await page.keyboard.press('Enter');
  await expect(page.locator('.tst-op[data-st=wrong]')).toContainText('Red');
  await expect(page.locator('.tst-src')).toContainText('Botany notebook');
  await page.locator('[data-act=tst-next]').click();
  await page.keyboard.press('a');
  await expect(page.getByRole('checkbox').first()).toBeChecked();
  await page.keyboard.press('1');
  await page.getByRole('checkbox', { name: /Petals/ }).click();
  await page.getByRole('checkbox', { name: /Sepals/ }).click();
  await page.locator('[data-act=tst-check]').click();
  await expect(page.locator('.tst-op[data-st=right]')).toHaveCount(2);
  await page.keyboard.press('ArrowLeft');
  await page.getByLabel('Question 3', { exact: true }).click();
  await page.getByLabel('Your answer').fill('iris');
  await page.getByLabel('Your answer').press('Enter');
  await expect(page.locator('.tst-said')).toHaveText('Right.');
  await page.keyboard.press('ArrowRight');
  await page.getByLabel('Your answer').fill('The petals are blue');
  await expect(page.locator('[data-act=tst-check]')).toBeEnabled();
  await page.getByText('Skip', { exact: true }).click();
  await expect(page.locator('.tst-res__n b')).toHaveText('2');
  await expect(page.locator('.tst-res__p')).toContainText('Retake in 3 days');
  await page.locator('.tst-sum').getByText('Choose a colour').click();
  await page.getByLabel('Question 4', { exact: true }).click();
  await page.locator('.tst-acts button').first().click();
  await page.getByText('Make cards from the misses').click();
  await expect(page.locator('.w51nd__c').first()).toContainText('Choose a colour');
  await page.getByLabel('Name', { exact: true }).fill('Corrections deck');
  await page.locator('[data-act=w51-nd-go]').click();
  await expect(page.locator('.sm-table')).toContainText('Corrections deck');
  await page.locator('.tst-res').getByText('Done').click();
  await expect(page.locator('.sm-tests')).toContainText('2 of 4');
  await expect(page.locator('.sm-tests')).toContainText('Retake in 3 days');
  await page.locator('.sd-list').getByText('Garden quiz').click();
  await expect(page.locator('.sd-list [data-act=sm-test]').filter({ hasText: 'Garden quiz' })).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('.tst-top')).not.toContainText('Garden quiz');
  await page.getByLabel('Close test').click();
  await expect(page.locator('.sd-list [data-act=sm-test]').filter({ hasText: 'Garden quiz' })).not.toHaveAttribute('aria-current', 'true');
});

test('a test keeps its place while a chat stands beside it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('.sm-tests').getByText('Garden quiz').click();
  const quiz = page.locator('.rvw.tst'), chat = page.locator('.tst-chat'), field = chat.getByLabel('Message', { exact: true });
  await page.locator('[data-act=tst-chat]').click();
  await expect(field).toBeFocused();
  await expect(chat.locator('.cmp-mention')).toContainText('Question 1');
  await expect(chat.locator('.cmp-mention')).toContainText('hints until you answer');
  const [left, right] = await Promise.all([quiz.locator('.tst-stage').boundingBox(), chat.boundingBox()]);
  if (!left || !right) {throw new Error('Two columns expected');}
  expect(left.x + left.width).toBeLessThanOrEqual(right.x + 1);

  // Letters in the message are words, not answers.
  await field.pressSequentially('a b');
  await expect(page.locator('.tst-op[aria-checked=true]')).toHaveCount(0);
  await page.getByRole('radio', { name: /Red/ }).click();
  await page.locator('[data-act=tst-check]').click();
  await expect(chat.locator('.cmp-mention')).toContainText('full explanation');
  await page.getByLabel('Question 2', { exact: true }).click();
  await expect(chat.locator('.cmp-mention')).toContainText('Question 2');
  await expect(field).toHaveValue('a b');
  await chat.getByLabel('Ask without Question 2').click();
  await expect(chat.locator('.cmp-mention')).toHaveCount(0);

  // With little room the chat covers the test and closing it brings the test back.
  await page.setViewportSize({ width: 960, height: 700 });
  await expect.poll(() => quiz.evaluate(test => (test.querySelector('.tst-chat')?.clientWidth ?? 0) / test.clientWidth)).toBe(1);
  await chat.getByLabel('Close chat').click();
  await expect(chat).toHaveCount(0);
  await expect(page.locator('.tst-q')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(quiz).toHaveCount(0);
});

test('manual card entry and its persisted count', async ({page}) => {
  await page.locator('.sm-table').getByText('Garden cards').click();
  const aside = page.locator('.sm-aside');
  await aside.getByText('Add cards', {exact:true}).click();
  await expect(aside.getByRole('button', {name:'Add card',exact:true})).toBeDisabled();
  await aside.getByText('Cancel').click();
  await aside.getByText('Add cards', {exact:true}).click();
  await aside.getByLabel('Question').fill('How many sepals?');
  await aside.getByLabel('Answer').fill('Three');
  await aside.getByRole('button', {name:'Add card',exact:true}).click();
  await expect(aside.locator('.sm-cards li')).toHaveCount(7);
  await page.keyboard.press('Escape');
  await page.locator('.sm-table').getByText('Garden cards').click();
  await expect(aside.locator('li').last()).toContainText('How many sepals?');
  await aside.locator('.ov-list .ref').first().click();
  await expect(page.locator('[data-rail=materials]')).toHaveAttribute('aria-current','page');
});

test('Finder selection and review by keyboard', async ({page}) => {
  const deck = page.locator('.sm-table tr.row').filter({hasText:'Garden cards'});
  await deck.click({modifiers:['ControlOrMeta']});
  await expect(page.getByRole('toolbar', { name:'Selection actions' })).toContainText('1 selected');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('toolbar', {name:'Selection actions'})).toHaveCount(0);
  await deck.press('Enter');
  await page.getByText('Review this deck').click();
  const card = page.locator('.s50c--top');
  await expect(card).toBeFocused();
  await card.press('Space');
  await expect(card).toHaveClass(/is-flipped/);
  await card.getByRole('button', {name:/Botany notebook/}).click();
  await expect(page.locator('.kb-app')).toHaveAttribute('data-aside', 'open');
});

test('card question opens an unsent prompt', async ({ page }) => {
  await page.getByText('Just 5 cards').click();
  await page.locator('.rvw-ask').click();
  await expect(page.locator('[data-rail=chats]')).toHaveAttribute('aria-current', 'page');
});

// Add more than two pages of decks and an archive full of tests. Only the
// side list contains those tests. The main table also shows archived decks.
const pagedShelf = String.raw`
import sys, tempfile
from pathlib import Path
from skaz.knowledge.ids import new_id
from skaz.knowledge.ingest.pages import spaced
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.page import Cite, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.study.format import DraftCard, DraftQuestion, deck_parts, test_parts
from skaz.knowledge.study.service import StudyService

base = Path(sys.argv[1]).resolve(strict=True)
if base.parent != Path(tempfile.gettempdir()).resolve() or not base.name.startswith("skaz-paper-"):
    raise ValueError("Expected disposable userData.")
docs = base / "Documents"
if docs.is_symlink() or (base / "data").is_symlink():
    raise ValueError("Expected profile directories.")
kb = KnowledgeService(base / "data", documents_dir=docs, documents_sandbox=docs)
try:
    kb.start()
    if kb.require().root.resolve() != docs / "SKAZ":
        raise ValueError("Expected the temporary library.")
    sentence = "The river runs east."
    mid = kb.create_material(INBOX_ID, "River sample", "text", [FragmentInput(sentence)]).manifest.id
    cites = (Cite(mid, 1, sentence),)
    shelf = StudyService(kb, None, language=lambda:"en").shelf
    def add(kind, title, parts):
        meta = PageMeta(new_id("pg"), kind, title=title, language="en", sources=(mid,), folders=(INBOX_ID,))
        kb.create_page(PageDocument(meta, spaced(parts)))
        return meta.skaz_id
    for i in range(38):
        question = DraftQuestion("short", f"Direction {i}?", ("east",), cites)
        parts = test_parts([(new_id("c"), question)], "en", new_id)
        shelf.archive(add("test", f"Old quiz {i:03}", parts))
    for i in range(137):
        card = DraftCard(f"Direction {i}?", "East", cites)
        add("deck", f"River deck {i:03}", deck_parts([(new_id("c"), card)], "en", new_id))
finally:
    kb.close()
`;

const shelfTest = test.extend({
  dir: async ({dir}, provide) => {
    await promisify(execFile)(python, ['-c', pagedShelf, dir], {cwd:root,env:environment(dir)});
    await provide(dir);
  },
});

declare global {
  var shelfProbe: {calls:number; copies:Array<string>; reviewed:number; release:()=>void};
}

shelfTest('Study selects all pages in table and sidebar order, cancels incomplete loads and reviews only active decks', async ({page, app}) => {
  const decks = ['Garden cards', ...Array.from({length:137}, (_,i) => 'River deck ' + String(i).padStart(3,'0'))];
  const archived = ['Archive cards', ...Array.from({length:38}, (_,i) => 'Old quiz ' + String(i).padStart(3,'0'))];
  const main = [...decks, 'Archive cards', 'Garden quiz'];
  const side = [...decks, 'Garden quiz', ...archived];
  const table = page.locator('.sm-table tr.row');
  const sidebar = page.locator('.sd-list [data-row]');
  const deck = table.filter({hasText:'Garden cards'});
  const quiz = page.locator('.sm-tests .sm-test').filter({hasText:'Garden quiz'});
  const archivedDeck = table.filter({hasText:'Archive cards'});
  const bar = page.getByRole('toolbar', {name:'Selection actions'});
  const review = bar.getByRole('button', {name:'Review'});
  await expect(archivedDeck).toBeAttached();
  await expect(quiz).toBeAttached();
  await expect(table).toHaveCount(37);
  await expect(sidebar).toHaveCount(73);

  // The first continuation is unexpectedly empty. Hold the second until
  // Escape. All subsequent requests run against the real temporary library.
  await app.evaluate(({clipboard}) => {
    const host = globalThis;
    const local = globalThis.fetch;
    const paused = new Promise<void>(release => {
      host.shelfProbe = {calls:0,copies:[],reviewed:0,release:() => release()};
    });
    clipboard.writeText = async text => {host.shelfProbe.copies.push(text);};
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {throw new Error('Offline study only');}
      if (url.pathname === '/kb/study-library/section') {
        const call = ++host.shelfProbe.calls;
        if (call === 1) {return Response.json([]);}
        if (call === 2) {await paused;}
      }
      if (url.pathname === '/kb/study/review' && typeof init?.body === 'string') {
        const data:unknown = JSON.parse(init.body);
        if (data && typeof data === 'object' && 'page_ids' in data && Array.isArray(data.page_ids)) {
          host.shelfProbe.reviewed = new Set(data.page_ids).size;
        }
      }
      return local(input,init);
    };
  });
  const copies = () => app.evaluate(() => globalThis.shelfProbe.copies);

  await deck.press('ControlOrMeta+a');
  await expect(page.locator('.toast')).toContainText('The study list changed');
  await expect(bar).toHaveCount(0);
  await deck.press('ControlOrMeta+a');
  await expect.poll(() => app.evaluate(() => globalThis.shelfProbe.calls)).toBe(2);
  await page.keyboard.press('ControlOrMeta+c');
  await expect(bar).toHaveCount(0);
  await page.keyboard.press('Escape');
  await app.evaluate(() => globalThis.shelfProbe.release());

  await deck.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  await expect(bar).toContainText(main.length + ' selected');
  await expect.poll(copies).toEqual([main.join('\n')]);
  await expect(review).toHaveCount(0);
  await expect(table).toHaveCount(37);
  await expect(table.filter({hasText:'River deck 136'})).toHaveCount(0);
  await sidebar.first().press('ControlOrMeta+a');
  await expect(bar).toContainText(side.length + ' selected');
  await expect(table.first()).toHaveAttribute('aria-selected','false');
  await expect(sidebar).toHaveCount(73);
  await expect(sidebar.filter({hasText:'Old quiz 037'})).toHaveCount(0);
  await bar.getByRole('button', {name:'Copy',exact:true}).click();
  await expect.poll(copies).toEqual([main.join('\n'),side.join('\n')]);
  await expect(review).toHaveCount(0);
  await bar.getByLabel('Clear selection').click();

  await deck.press('ControlOrMeta+a');
  await expect(bar).toContainText(main.length + ' selected');
  await quiz.click({modifiers:['ControlOrMeta'],position:{x:12,y:12}});
  await expect(review).toHaveCount(0);
  await archivedDeck.click({modifiers:['ControlOrMeta'],position:{x:12,y:12}});
  await expect(bar).toContainText(decks.length + ' selected');
  await review.click();
  await expect.poll(() => app.evaluate(() => globalThis.shelfProbe.reviewed)).toBe(decks.length);
  await expect(page.locator('.s50c--top')).toBeVisible();
  await page.keyboard.press('Escape');
});

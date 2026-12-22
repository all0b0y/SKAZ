import { studyTest as test, expect } from './fixture';

test.beforeEach(async ({ page }) => {
  await page.locator('[data-rail=notifications]').click();
  await expect(page.locator('.nb-queue')).toContainText('Compare two notes');
});

test('read marks, log, filters and persisted alert settings', async ({ page }) => {
  await page.getByText('Mark all read').click();
  await expect(page.locator('.tb-meta')).toContainText('All read');
  await expect(page.locator('[data-rail=notifications] .kb-badge')).toHaveCount(0);
  for (const name of ['Decisions', 'Materials ready', 'New connections', 'Exports']) {
    const rule = page.getByRole('switch', { name, exact: true });
    const on = await rule.getAttribute('aria-checked');
    await rule.click();
    await expect(rule).toHaveAttribute('aria-checked', on === 'true' ? 'false' : 'true');
  }
  await page.locator('.sd-list .sd-row').filter({ hasText: 'Updates' }).click();
  await expect(page.locator('.nb-queue')).toHaveCount(0);
  await page.locator('.sd-list .sd-row').filter({ hasText: 'Decisions' }).click();
  await expect(page.locator('.nb-log')).toHaveCount(0);
  await page.locator('.sd-list .sd-row').filter({ hasText: 'All' }).click();
  await page.locator('.nb-log__r').filter({ hasText: 'Notebook ready' }).getByText('Open').click();
  await expect(page.locator('[data-rail=materials]')).toHaveAttribute('aria-current', 'page');
});

test('one open decision, link, compare and partial correction', async ({ page }) => {
  const decision = (title: string) => page.locator('.nb-q').filter({ hasText: title });
  const compare = decision('Compare two notes');
  await compare.locator('.nb-q__t').click();
  await expect(compare.locator('blockquote')).toHaveCount(2);
  await decision('Source moved').locator('.nb-q__t').click();
  await expect(compare.locator('.nb-q__t')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByLabel('New address')).toBeVisible();
  await decision('Source moved').getByText('Keep old').click();
  await expect(decision('Source moved')).toHaveCount(0);
  await compare.getByText('Keep', { exact: true }).click();
  await expect(page.locator('.nb-log')).toContainText('Compare two notes');
  const corrections = decision('Check two words');
  await corrections.locator('.nb-q__t').click();
  await corrections.locator('.box').last().click();
  await expect(corrections.locator('.nb-cn')).toHaveText('1');
  await corrections.locator('.btn.fill').click();
  await expect(page.locator('.nb-clear')).toContainText('Nothing needs you');
  await expect(page.locator('.nb-log')).toContainText('Corrections reviewed');
});

test('undo reopens local decisions and read-in-context opens the source', async ({page}) => {
  const link = page.locator('.nb-q').filter({hasText:'Source moved'});
  await link.getByText('Update').click();
  await expect(link.getByLabel('New address')).toBeFocused();
  await expect(link.getByText('Update')).toBeDisabled();
  await link.getByText('Keep old').click();
  await expect(link).toHaveCount(0);
  await page.locator('.toast').getByText('Undo').click();
  await expect(link).toHaveCount(1);
  const comparison = page.locator('.nb-q').filter({hasText:'Compare two notes'});
  await comparison.getByText('Keep', {exact:true}).click();
  await expect(comparison).toHaveCount(0);
  await page.locator('.toast').getByText('Undo').click();
  await expect(comparison).toHaveCount(1);
  await page.getByText('Read in context').click();
  await expect(page.locator('[data-rail=materials]')).toHaveAttribute('aria-current','page');
});

test('the journal marks only updates as read', async ({page}) => {
  const queue = page.locator('.nb-q');
  await expect(queue).toHaveCount(3);
  await expect(page.locator('.nb-log__r.is-unread')).toHaveCount(0,{timeout:6500});
  await expect(queue).toHaveCount(3);
  await expect(page.locator('.tb-meta')).toContainText('3 unread');
});

test('wiki fix scrolls to the explanation on the relevant page', async ({ page }) => {
  await page.evaluate(() => {
    const scroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (options) {
      if (this.matches('.wk-page [data-block]')) { this.setAttribute('data-scrolled','true'); }
      scroll.call(this, options);
    };
  });
  await page.getByText('See the fix').click();
  await expect(page.locator('[data-rail=wiki]')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.wk-page [data-scrolled]')).toContainText('The iris has three petals');
});

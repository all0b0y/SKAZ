import { chatTest, expect } from './fixture';

chatTest('restoring up to forty open chats keeps both rows inside the viewport', async ({page}) => {
  const tabs = page.getByRole('tablist', {name:'Open chats'});
  const selected = tabs.locator('.kb-tab[aria-selected=true]');
  const more = tabs.locator('.t54-more');
  for (const count of [1, 3, 8, 40]) {
    await page.setViewportSize({width:1280, height:800});
    await page.evaluate(total => {
      const ids = Array.from({length: total}, (_, index) => 'list' + (index + 1));
      localStorage.setItem('paper.openChatIds', JSON.stringify(ids));
    }, count);
    await page.reload();
    await expect(page.locator('.kb-app')).toHaveAttribute('data-ready', 'true');
    if (count <= 8) {
      await expect(tabs.getByRole('tab')).toHaveCount(count);
      await expect(more).toHaveCount(0);
      await tabs.getByRole('tab').last().click();
    } else {
      await more.click();
      const menu = page.getByRole('menu',{name:'More tabs'});
      await expect(menu.getByRole('menuitem')).toHaveCount(count - await tabs.getByRole('tab').count());
      await menu.getByRole('menuitem',{name:'Reading 40',exact:true}).click();
      await expect(menu).toHaveCount(0);
    }
    await expect(selected).toHaveAttribute('title','Reading ' + count);
    await expect(selected.locator('.x')).toBeVisible();
    if (count === 8) {
      await expect(tabs.getByRole('tab')).toHaveCount(8);
      const first = tabs.getByRole('tab').first();
      await expect(first.locator('.x')).toBeHidden();
      await first.hover();
      await expect(first.locator('.x')).toBeVisible();
    }
    for (const width of [960, 1180, 1280, 1440]) {
      await page.setViewportSize({width, height: 800});
      const widths = await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(requestAnimationFrame);
        const [app, bar, sheet] = Array.from(document.querySelectorAll('.kb-app, .kb-titlebar, .kb-body'),
          node => node.getBoundingClientRect());
        return [window.innerWidth, app?.width, document.documentElement.scrollWidth, (bar?.right ?? 0) - (sheet?.right ?? -1)];
      });
      expect(widths, count + ' open chats at ' + width).toEqual([width, width, width, 0]);
      await expect(selected).toBeInViewport({ratio:1});
      await expect.poll(() => tabs.evaluate(row => {
        const box = row.getBoundingClientRect();
        const cells = [...row.querySelectorAll('.kb-tab')];
        return row.scrollWidth <= row.clientWidth && cells.every(cell => {
          const rect = cell.getBoundingClientRect();
          return rect.left >= box.left && rect.right <= box.right && rect.width <= 220
            && rect.width >= (cell.getAttribute('aria-selected') === 'true' ? 148 : 96);
        });
      })).toBe(true);
      if (count === 40) {
        await expect(more).toHaveText((count - await tabs.getByRole('tab').count()) + ' more');
      }
    }
    if (count === 40) {
      await page.keyboard.press('ControlOrMeta+1');
      await expect(selected).toHaveAttribute('title','Reading 1');
    }
  }
});

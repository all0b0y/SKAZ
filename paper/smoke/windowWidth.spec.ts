import { chatTest, expect } from './fixture';

chatTest('restoring up to forty open chats keeps both rows inside the viewport', async ({page}) => {
  for (const count of [1, 3, 8, 40]) {
    await page.evaluate(total => {
      const ids = Array.from({length: total}, (_, index) => 'list' + (index + 1));
      localStorage.setItem('paper.openChatIds', JSON.stringify(ids));
    }, count);
    await page.reload();
    await expect(page.locator('.kb-app')).toHaveAttribute('data-ready', 'true');
    await expect(page.locator('.kb-tabs .kb-tab')).toHaveCount(count);
    for (const width of [960, 1180, 1280, 1440]) {
      await page.setViewportSize({width, height: 800});
      const widths = await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(requestAnimationFrame);
        return [window.innerWidth, ...Array.from(document.querySelectorAll('.kb-titlebar, .kb-body'),
          node => node.getBoundingClientRect().width)];
      });
      expect(widths, count + ' open chats at ' + width).toEqual([width, width, width]);
    }
  }
});

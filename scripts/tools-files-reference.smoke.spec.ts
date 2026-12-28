import { test, expect } from '@playwright/test';
import { verifyReferenceMotion } from './tools-files041/motion';
import { compare, dialogShadow, openMock, saveReference, shadow, sizes, themes } from './tools-files041/shadows';

// Only this reference suite can write the golden PNGs. It only ever opens the approved local HTML.
for (const theme of themes) { for (const width of sizes) {
  test('V2 reference and shadow-removal control ' + theme + ' ' + width, async ({ browser }) => {
    const page = await browser.newPage({ viewport: { width, height: 920 }, deviceScaleFactor: 1 });
    try {
      for (const surface of ['tools', 'chat'] as const) {
        await openMock(page, surface, theme);
        const captures = surface === 'tools' ? ['pill', 'idle', 'dialog'] : ['dialog'];
        for (const kind of captures) {
          if (kind === 'dialog') {
            if (surface === 'tools') { await page.getByRole('button', { name: 'Add MCP' }).click(); }
            else {
              // r052 uses the standard chat dialog for Export. The app's file
              // preview uses this same edge. V4 exercises the real file action.
              await page.getByRole('button', { name: 'More', exact: true }).click();
              await page.getByRole('dialog', { name: 'Chat actions' })
                .getByRole('button', { name: 'Export', exact: true }).click();
            }
          }
          const target = kind === 'pill' ? page.getByRole('tab', { name: /^Connections/, selected: true })
            : kind === 'idle' ? page.getByRole('tab', { name: /^Skills/, selected: false })
              : page.getByRole('dialog', { name: surface === 'tools' ? 'Add MCP' : 'Export chat' });
          const dialog = kind === 'dialog';
          const name = [surface, dialog ? 'dialog-neutral' : kind, theme, width].join('-');
          const measure = dialog ? dialogShadow : shadow;
          const sample = await measure(page, target);
          if (process.env[dialog ? 'SKAZ_RECORD_DIALOG_GROUND' : 'SKAZ_RECORD_APPROVED_HTML'] === '1') { saveReference(name, sample); }
          expect(await compare(page, name, sample.delta)).toBe(0);
          await target.evaluate(el => el.style.setProperty('box-shadow', 'none', 'important'));
          const missing = dialog ? await dialogShadow(page, target, true) : await shadow(page, target);
          await target.evaluate(el => el.style.removeProperty('box-shadow'));
          const diff = await compare(page, name, missing.delta);
          if (kind === 'idle') { expect(diff).toBe(0); }
          else { expect(diff, name + ' must detect a removed shadow').toBeGreaterThan(4); }
        }
      }
    } finally { await page.close(); }
  });
} }

test('V3 deterministic motion control on the approved HTML', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  await openMock(page, 'tools', 'light', true);
  await verifyReferenceMotion(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openMock(page, 'tools', 'light', true);
  await verifyReferenceMotion(page, true);
});

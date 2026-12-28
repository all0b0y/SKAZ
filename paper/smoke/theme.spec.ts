import { expect, test } from './fixture';
import { openSettings } from './navigate';

const linear = (n: number) => n <= 10 ? n / 3294.6 : ((n / 255 + .055) / 1.055) ** 2.4;
function luminance([red, green, blue]: Array<number>) {
  return linear(red!) * .2126 + linear(green!) * .7152 + linear(blue!) * .0722;
}

test('A5 · native theme follows SKAZ and the light frame stays warm on a dark desktop', async ({app, page}, info) => {
  const native = () => app.evaluate(({nativeTheme}) => nativeTheme.themeSource);
  // Clear Playwright's default light override to exercise Electron's system preference.
  await page.emulateMedia({colorScheme:null});
  await expect.poll(native).toBe('light');
  await openSettings(page);
  await page.locator('#set-nav [data-v=look]').click();
  const theme = page.locator('#set-body [data-row=theme]');
  await theme.getByRole('radio', {name:'Dark'}).click();
  await expect.poll(native).toBe('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await theme.getByRole('radio', {name:'System'}).click();
  await expect.poll(native).toBe('system');
  const dark = await app.evaluate(({nativeTheme}) => nativeTheme.shouldUseDarkColors);
  await expect(page.locator('html')).toHaveAttribute('data-theme', dark ? 'dark' : 'light');

  if (!dark) { await page.emulateMedia({colorScheme:'dark'}); }
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await theme.getByRole('radio', {name:'Light'}).click();
  await expect.poll(native).toBe('light');
  expect(await app.evaluate(({nativeTheme}) => nativeTheme.shouldUseDarkColors)).toBe(false);
  await expect(page.locator('html')).toHaveAttribute('data-theme','light');
  await expect(page.locator('.kb-main')).toHaveCSS('background-color','rgb(252, 250, 245)');
  await expect(theme.locator('.seg')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
  const png = await page.screenshot({scale:'css', omitBackground:true, animations:'disabled'});
  await info.attach('A5-light', {body:png,contentType:'image/png'});
  const colors = await page.evaluate(async encoded => {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], {type:'image/png'}));
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d')!;
    const rgb = (x:number, y:number) => Array.from(ctx.getImageData(x,y,1,1).data).slice(0,3);
    const frame = (underlay:string) => {
      ctx.fillStyle = underlay;
      ctx.fillRect(0,0,image.width,image.height);
      ctx.drawImage(image,0,0);
      return rgb(image.width - 3, Math.floor(image.height / 2));
    };
    const paper = getComputedStyle(document.querySelector('.kb-main')!).backgroundColor;
    const ink = getComputedStyle(document.body).color;
    const muted = getComputedStyle(document.querySelector('[data-row=theme] [aria-checked=false]')!).color;
    const parse = (value:string) => {
      ctx.fillStyle = paper;
      ctx.fillRect(0,0,1,1);
      ctx.fillStyle = value;
      ctx.fillRect(0,0,1,1);
      return rgb(0,0);
    };
    // Native glass isn't included in renderer screenshots. Use A5's neutral
    // sample for contrast and a second dark underlay for the warmth check.
    return {frame:frame('#d4d4d6'), darkFrame:frame('#121110'), page:parse(paper), ink:parse(ink), muted:parse(muted)};
  }, png.toString('base64'));
  await info.attach('A5-colors', {body:JSON.stringify({systemDark:dark, ...colors}), contentType:'application/json'});
  expect(colors.darkFrame[0]!).toBeGreaterThan(colors.darkFrame[2]!);
  for (const text of [colors.ink, colors.muted]) {
    for (const surface of [colors.page, colors.frame]) {
      expect((luminance(surface) + .05) / (luminance(text) + .05)).toBeGreaterThanOrEqual(4.5);
    }
  }
});

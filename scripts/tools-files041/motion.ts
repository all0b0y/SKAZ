import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

async function pose(target: Locator) {
  return target.evaluate(el => {
    const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
    return [m.e, m.a, m.d];
  });
}
async function sampleAt(target: Locator, time: number) {
  await target.evaluate((el, t) => {
    const animation = el.getAnimations()[0]; if (!animation) { throw new Error('No tab transition'); }
    animation.pause(); animation.currentTime = t;
  }, time);
  return pose(target);
}

export async function verifyMotion(page: Page, pill: Locator, tab: (page: Page, name: string) => Locator) {
  for (const name of ['Skills', 'Connections']) {
    const button = tab(page, name);
    const geometry = await button.boundingBox();
    const textBounds = () => button.evaluate(el => {
      const text = [...el.childNodes].find(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) ?? el;
      const range = document.createRange(); range.selectNodeContents(text);
      const r = range.getBoundingClientRect(); return [r.x, r.y, r.width, r.height];
    });
    const label = await textBounds();
    await button.click();
    const animationTime = await pill.evaluate(el => el.getAnimations()[0]?.effect?.getTiming().duration);
    expect(animationTime).toBeCloseTo(280, 0);
    const stretch = await sampleAt(pill, 280 * .34);
    expect(stretch[1]).toBeCloseTo(1.14, 2); expect(stretch[2]).toBeCloseTo(.91, 2);
    const squeeze = await sampleAt(pill, 280 * .72);
    expect(squeeze[1]).toBeCloseTo(.955, 2); expect(squeeze[2]).toBeCloseTo(1.055, 2);
    expect(await button.boundingBox()).toEqual(geometry);
    expect(await textBounds()).toEqual(label);
    await sampleAt(pill, 280);
    if (!geometry) { throw new Error('Missing initial tab geometry'); }
    expect((await pill.boundingBox())?.x).toBeCloseTo(geometry.x, 0);
  }
  await tab(page, 'Skills').click();
  const mid = await sampleAt(pill, 95);
  // Both operations in one browser task so a compositor tick cannot advance the new transition.
  await tab(page, 'Connections').evaluate(el => {
    if (!('click' in el)) { throw new Error('Expected a clickable tab'); }
    el.click();
    const tabList = el.closest('[role="tablist"]');
    if (!tabList) { throw new Error('Missing tab list'); }
    for (const a of tabList.getAnimations({ subtree: true })) { a.pause(); a.currentTime = 0; }
  });
  const reverse = await pose(pill);
  reverse.forEach((value, i) => {
    const previous = mid[i];
    if (previous === undefined) { throw new Error('Missing animation sample'); }
    expect(value).toBeCloseTo(previous, 2);
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => pill.evaluate(el => el.getAnimations().length)).toBe(0);
  await tab(page, 'Connections').focus(); await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'Skills')).toBeFocused();
  expect(await pill.evaluate(el => el.getAnimations().length)).toBe(0);
}

// r052 replaces the tab list on every switch. Each row enters in sequence,
// while the tab labels stay in place. Sample both directions in a single
// browser task per switch so animation frames cannot race the measurements.
export async function verifyReferenceMotion(page: Page, reduced = false) {
  for (const name of ['Skills', 'Connections']) {
    const button = page.getByRole('tab', { name: new RegExp('^' + name) });
    await expect(button).toHaveAttribute('aria-selected', 'false');
    const geometry = await button.boundingBox();
    const samples = await button.evaluate((el, calm) => {
      if (!('click' in el)) { throw new Error('Expected a tab button'); }
      el.click();
      return [...document.querySelectorAll('#set-body .s51-tool')].map(row => {
        const animations = row.getAnimations();
        if (calm) { return { count: animations.length }; }
        const animation = animations[0];
        if (!animation?.effect) { throw new Error('Missing reference row animation'); }
        const { delay, duration } = animation.effect.getTiming();
        animation.pause();
        const at = (ms: number) => {
          animation.currentTime = delay + ms;
          const style = getComputedStyle(row);
          return { opacity: Number(style.opacity), y: new DOMMatrixReadOnly(style.transform).f };
        };
        return { count: animations.length, delay, duration, begin: at(0), mid: at(190), end: at(380) };
      });
    }, reduced);
    expect(samples.length).toBeGreaterThan(1);
    for (const [index, sample] of samples.entries()) {
      expect(sample.count).toBe(reduced ? 0 : 1);
      if (!reduced) {
        expect(sample.delay).toBeCloseTo(index * 30);
        expect(sample.duration).toBe(380);
        expect(sample.begin).toEqual({ opacity: 0, y: 6 });
        expect(sample.mid?.opacity).toBeGreaterThan(0);
        expect(sample.mid?.opacity).toBeLessThan(1);
        expect(sample.mid?.y).toBeGreaterThan(0);
        expect(sample.mid?.y).toBeLessThan(6);
        expect(sample.end).toEqual({ opacity: 1, y: 0 });
      }
    }
    await expect(button).toHaveAttribute('aria-selected', 'true');
    expect(await button.boundingBox()).toEqual(geometry);
  }
}

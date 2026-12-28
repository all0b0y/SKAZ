import { setTimeout as sleep } from 'node:timers/promises'
import type { ZooStats } from '../src/composer/zoo.js'
import { test, expect } from './fixture'

for (const scene of ['sheet', 'pond'] as const) {
test('[perf:C03] B1 ' + scene + ' releases idle canvases and only wakes on activity outside typing', async ({page}) => {
  await page.emulateMedia({reducedMotion:'no-preference'})
  await page.evaluate(zooScene => localStorage.setItem('paper.look', JSON.stringify({
    motion:'full', animals:true, zooSize:'m', zooCount:'some', zooScene,
  })), scene)
  await page.reload()
  await page.bringToFront()
  const sheet = page.locator('.h8-zoo')
  const stats = () => sheet.evaluate((node: HTMLElement & { zooStats?: () => ZooStats }) => node.zooStats?.())
  await expect(sheet).toHaveCSS('background-size','10px 10px, 10px 10px')
  await expect.poll(stats).toMatchObject({running:true, animals:7})
  const area = await sheet.boundingBox()
  if (!area) {throw new Error('Animal sheet is missing')}
  await page.mouse.move(area.x + 32, area.y + 64)

  // Measure real time, including the staggered exits, without polling the page.
  await sleep(35_000)
  const idle = await stats()
  expect(idle).toMatchObject({running:false, animals:0})
  await expect(sheet.locator('.h8-one')).toHaveCount(0)
  // The water stays as one still picture. An open sheet keeps nothing.
  await expect(sheet.locator('canvas')).toHaveCount(scene === 'pond' ? 1 : 0)
  if (scene === 'sheet') {expect(idle).toMatchObject({bytes:0})}
  const field = page.locator('.cmp__field')
  await field.focus()
  await field.pressSequentially('Draft')
  await expect(field).toHaveValue('Draft')
  expect(await stats()).toEqual(idle)
  await page.mouse.move(area.x + 112, area.y + 64)
  await sleep(4000)
  expect(await stats()).toMatchObject({running:true, animals:7, waiting:0})
  await expect(sheet.locator('.h8-one')).toHaveCount(7)
  await field.clear()
})
}

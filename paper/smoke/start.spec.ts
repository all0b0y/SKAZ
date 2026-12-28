import type {ElectronApplication} from 'playwright'
import {CHANNELS} from '../../electron/channels'
import {expect,onboardingTest,test} from './fixture'

/** Holds the answer about the backend back, as on a slow start. The returned function lets the library open. */
async function hold(app:ElectronApplication) {
  await app.evaluate(({ipcMain},channel)=>{
    ipcMain.removeHandler(channel)
    const opened = new Promise<void>(resolve=>{ipcMain.once('smoke:open-library',()=>resolve())})
    ipcMain.handle(channel,async()=>{await opened; return {phase:'ready'}})
  },CHANNELS.status)
  return ()=>app.evaluate(({ipcMain})=>{ipcMain.emit('smoke:open-library')})
}

test('SKAZ starts with its character in the pond, which gives way to the home screen',async({app,page})=>{
  await page.emulateMedia({reducedMotion:'no-preference'})
  const open = await hold(app)
  await page.reload()
  const start = page.getByRole('status',{name:'Loading SKAZ',exact:true}), life = start.locator('canvas[data-scene=pond]')
  await expect(life).toBeVisible()
  await expect(page.locator('.kb-main .animal-loader')).toHaveCount(0)
  const frame = ()=>life.evaluate((node:HTMLCanvasElement)=>node.toDataURL())
  const first = await frame()
  await expect.poll(async()=>await frame()!==first).toBe(true)
  await open()
  await expect(page.locator('.hm-title')).toBeVisible()
  await expect(page.locator('.pond-start')).toHaveCount(0)
  await page.locator('.cmp--home .cmp__field').click()
})

onboardingTest('the start gives way to the first setup',async({app,page})=>{
  const open = await hold(app)
  await page.reload()
  await expect(page.locator('.pond-start canvas[data-scene=pond]')).toBeVisible()
  await open()
  await expect(page.locator('.o50, [role=dialog][aria-label="Getting started"]').first()).toBeVisible()
  await expect(page.locator('.pond-start')).toHaveCount(0)
})

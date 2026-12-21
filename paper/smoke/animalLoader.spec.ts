import {chatTest as test,expect} from './fixture'

test('a pending answer animates the selected animal, respects reduced motion and stops on cancel',async({app,page})=>{
  await page.emulateMedia({reducedMotion:'no-preference'})
  await page.locator('.z9-open').click()
  const choices = page.getByRole('dialog',{name:'Animals',exact:true})
  const enabled = choices.getByRole('switch')
  if (await enabled.getAttribute('aria-checked')==='false') {await enabled.click()}
  for (const button of await choices.locator('.z9-sp:not([data-k=koi])').all()) {
    if (await button.getAttribute('aria-pressed')==='true') {await button.click()}
  }
  await page.keyboard.press('Escape')

  // Hold the disposable chat bridge open without generating a model response.
  await app.evaluate(()=>{globalThis.paperChatHarness.paperStream.manual=true})
  await page.locator('.cmp--home[data-context-ready=true] .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  const loader = page.locator('.turn .g-work canvas[data-animal=koi]')
  await expect(loader).toBeVisible()
  await expect(page.locator('.animal-loader:visible')).toHaveCount(1)
  const frame = ()=>loader.evaluate((node:HTMLCanvasElement)=>node.toDataURL())
  const first = await frame()
  await expect.poll(async()=>await frame()!==first).toBe(true)
  await page.emulateMedia({reducedMotion:'reduce'})
  await expect(page.locator('html')).toHaveAttribute('data-motion','calm')
  await page.evaluate(()=>new Promise<void>(resolve=>{
    requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))
  }))
  const still = await frame()
  await page.evaluate(()=>new Promise<void>(resolve=>{
    const start = performance.now()
    function check(now:number) {
      if (now-start>180) {resolve()}
      else {requestAnimationFrame(check)}
    }
    requestAnimationFrame(check)
  }))
  expect(await frame()===still).toBe(true)
  await page.emulateMedia({reducedMotion:'no-preference'})
  await expect.poll(async()=>await frame()!==still).toBe(true)
  await page.getByRole('button',{name:'Stop',exact:true}).click()
  await expect(loader).toHaveCount(0)
})

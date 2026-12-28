import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { KbLocalResultFile } from '../src/types'
import { installChatBridge } from './chatBridge'
import { environment, python, root } from './desktop'
import { expect, test as base } from './fixture'
import { showAllChats } from './navigate'

type Saved = {name: string; bytes: Array<number>}

declare global {
  interface Window { resultDownloads: Array<Promise<Saved>> }
}

// The ordinary chat fixture keeps its single CSV preview. Opt in only on the
// empty, private test profile, before starting its Electron process.
const test = base.extend({
  dir: async ({dir}, provide) => {
    await promisify(execFile)(python, [
      join(root, 'paper/smoke/chat_seed.py'), join(dir, 'data'), join(dir, 'Documents/SKAZ'), '--result-files',
    ], {cwd:root, env:environment(dir)})
    await provide(dir)
  },
})

test('visible PNG thumbnail and both result download controls use the exact local CSV and PNG bytes', async ({app, page}) => {
  await installChatBridge(app, page)
  await page.reload()
  await expect(page.locator('.kb-app[data-ready=true]')).toBeVisible({timeout:15_000})

  await app.evaluate(({session}) => {
    // Even if the UI moves away from anchors, never let a file reach Downloads.
    session.defaultSession.on('will-download', event => event.preventDefault())
    const reads: Array<string> = []
    Object.assign(globalThis, {paperResultReads:reads})
    const original = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href)
      if (url.pathname.startsWith('/kb/chats/legacy/messages/old-a/files/')) {reads.push(url.pathname)}
      return original(input, init)
    }
  })
  const reads = () => app.evaluate(() => {
    const host: object = globalThis
    return 'paperResultReads' in host ? host.paperResultReads : []
  })
  await page.evaluate(() => {
    window.resultDownloads = []
    const objects = new Map<string, Blob>()
    const create = URL.createObjectURL
    URL.createObjectURL = source => {
      const url = create.call(URL, source)
      if ('arrayBuffer' in source) {objects.set(url, source)}
      return url
    }
    HTMLAnchorElement.prototype.click = function () {
      const name = this.download
      const file = objects.get(this.href)
      if (!name || !file) {throw new Error('Expected a local result blob')}
      objects.delete(this.href)
      window.resultDownloads.push(file.arrayBuffer().then(content => ({name, bytes:Array.from(new Uint8Array(content))})))
    }
  })
  const saved = () => page.evaluate(() => Promise.all(window.resultDownloads))

  // Hold the original result strip outside layout until its intersection changes.
  const hidden = await page.addStyleTag({content:'.rf53s { display: none !important }'})
  await showAllChats(page)
  await page.locator('.sd-list').getByText('Earlier discussion').click()
  await expect(page.locator('.rf53')).toHaveCount(2)
  expect(await reads()).toEqual([])
  await hidden.evaluate(el => {el.parentNode?.removeChild(el)})
  const png = page.getByRole('group', {name:'Result file observations.png'})
  const csv = page.getByRole('group', {name:'Result file observations.csv'})
  await png.scrollIntoViewIfNeeded()
  const tile = png.locator('.rf53__thumb')
  const thumbnail = tile.locator('img')
  await expect(tile).toHaveCSS('width', '42px')
  await expect(tile).toHaveCSS('height', '42px')
  await expect(thumbnail).toHaveCSS('width', '40px')
  await expect(thumbnail).toHaveCSS('height', '40px')
  await expect.poll(() => thumbnail.evaluate(img =>
    'naturalWidth' in img && 'naturalHeight' in img && [img.naturalWidth, img.naturalHeight])).toEqual([16, 12])
  await expect(csv.locator('.rf53__tile')).toHaveText('CSV')
  const path = '/kb/chats/legacy/messages/old-a/files/picture'
  expect(await reads()).toEqual([path])
  expect(await saved()).toEqual([])

  const data = await page.evaluate(async path => {
    const result = await window.skaz.request<KbLocalResultFile>({method:'GET', path})
    if (!result.ok) {throw new Error(result.detail)}
    return result.data.data
  }, path)
  const src = 'data:image/png;base64,' + data
  await expect(thumbnail).toHaveAttribute('src', src)
  const picture = {name:'observations.png', bytes:Array.from(Buffer.from(data, 'base64'))}
  const table = {name:'observations.csv', bytes:Array.from(Buffer.from('key,value\n"Value, one",42\n'))}
  const expected: Array<Saved> = []
  for (const [row, result] of [[csv, table], [png, picture]] as const) {
    await row.getByRole('button', {name:'Download'}).click()
    expected.push(result)
    await expect.poll(saved).toEqual(expected)
    await row.getByRole('button', {name:'Preview'}).click()
    const preview = page.getByRole('dialog', {name:result.name})
    if (result === table) {
      await expect(preview.locator('thead th')).toHaveText(['key', 'value'])
      await expect(preview.locator('tbody td')).toHaveText(['Value, one', '42'])
    } else {
      const image = preview.locator('.rf53-dlg__img img')
      await expect(image).toHaveAttribute('src', src)
      await expect.poll(() => image.evaluate(img => 'naturalWidth' in img && img.naturalWidth)).toBe(16)
    }
    await preview.getByRole('button', {name:'Download'}).click()
    expected.push(result)
    await expect.poll(saved).toEqual(expected)
    if (result === table) {await preview.getByRole('button', {name:'Close'}).click()}
    else {await page.keyboard.press('Escape')}
    await expect(preview).toHaveCount(0)
  }
})

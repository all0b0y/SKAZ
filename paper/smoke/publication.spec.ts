import { expect, test } from './fixture'
import type { KbDatedMaterials, KbMaterialPublication } from '../src/types'
import { filterYears, showPublications } from './showPublications'

test('H1, H3 · an undated library stays visible, and edits of its dates persist', async ({ page }) => {
  const titles = ['Field observations', 'Study group', 'Reading notes', 'Seminar handout']
  await page.evaluate(async items => {
    for (const title of items) {
      const response = await window.skaz.request({
        method: 'POST', path: '/kb/materials/text',
        body: { title, text: title + ' with no publication date.', folder_id: 'fld-inbox', to_wiki: false },
      })
      if (!response.ok) {throw new Error(response.detail)}
    }
  }, titles)
  let httpRequests = 0
  page.on('request', request => {
    if (/^https?:/.test(request.url())) {httpRequests++}
  })
  await page.locator('[data-rail=materials]').click()
  await expect(page.locator('.mt-row')).toHaveCount(titles.length)
  expect(httpRequests).toBe(0)
  const materials = await page.evaluate(async () => {
    const reply = await window.skaz.request<KbDatedMaterials>({
      method: 'POST', path: '/kb/materials/by-publication', body: { dates: { unknown: 'separate' } },
    })
    if (!reply.ok) {throw new Error(reply.detail)}
    return reply.data
  })
  expect(materials.unknown_count).toBe(titles.length)
  const source = materials.unknown_date.find(item => item.title === 'Field observations')
  if (!source) {throw new Error('Expected the synthetic text without a year')}
  const stored = () => page.evaluate(async id => {
    const reply = await window.skaz.request<KbMaterialPublication>({
      method: 'GET', path: '/kb/materials/' + id + '/publication',
    })
    if (!reply.ok) {throw new Error(reply.detail)}
    return reply.data.publication
  }, source.material_id)
  const editor = page.getByRole('dialog', { name: 'Publication date' })
  const row = page.locator('.mt-row').filter({ hasText: source.title })
  const detail = page.locator('.m50p__dl button.d')
  await row.click()
  await expect(detail).toHaveText('Set date')
  await detail.click()
  await expect(editor).toContainText(source.title)
  await editor.getByLabel('Year').fill('2014')
  await editor.getByRole('button', { name: 'Save' }).click()
  await expect(editor).toHaveCount(0)
  expect(await stored()).toMatchObject({ year: 2014, origin: 'user' })
  await expect(row.locator('button.d')).toContainText('2014')
  await row.locator('button.d').click()
  await editor.getByRole('button', { name: 'Change' }).click()
  await editor.getByLabel('Year').fill('2016')
  await editor.getByRole('button', { name: 'Save' }).click()
  await expect(row.locator('button.d')).toContainText('2016')
  await expect(detail).toContainText('2016')
  await detail.click()
  await editor.getByRole('button', { name: 'Change' }).click()
  await editor.getByRole('button', { name: 'It has no date, stop asking' }).click()
  await expect(detail).toHaveText('Set date')
  await expect(row.locator('button.d')).toBeEmpty()
  expect(await stored()).toMatchObject({ year: null, origin: 'user' })
  // The texts were looked through when they were added, so another look is not offered.
  await filterYears(page)
  await expect(page.locator('.m54-years')).toContainText('Include 4 without a date')
  await expect(page.locator('.mt-row')).toHaveCount(4)
  await expect(page.locator('.x54-job')).toHaveCount(0)
})

test('H1, H3, H4 · estimates and undated papers survive an explicit year filter', async ({ app, page }) => {
  const writes = await showPublications(app, page, [
    { title: 'Feedback timing', checked: '2026-12-15T12:00:00Z' },
    { title: 'Memory models', year: 2024, month: 3 },
    { title: 'Earlier work', year: 2018 },
    { title: 'Working notes' },
    { title: 'Spacing in classrooms', year: 2021, guess: true },
  ])
  const rows = page.locator('.x-row.x54-r')
  await expect(rows).toHaveCount(5)
  await filterYears(page)
  await expect(rows).toHaveCount(4)
  await expect(rows.filter({ hasText: 'Earlier work' })).toHaveCount(0)
  await expect(rows.filter({ hasText: 'Memory models' }).locator('.d')).toContainText('2024')
  await expect(rows.filter({ hasText: 'Memory models' }).locator('.d small')).toHaveText('Mar')
  await expect(rows.filter({ hasText: 'Spacing in classrooms' }).locator('.d')).toContainText('about 2021')
  await expect(rows.filter({ hasText: 'Spacing in classrooms' }).locator('.d small')).toHaveText('from the text')
  await expect(rows.filter({ hasText: 'Feedback timing' }).locator('.d small')).toHaveText('checked 15 Dec')
  await expect(rows.nth(2).locator('.d')).toContainText('No date')
  await expect(rows.nth(3).locator('.d')).toContainText('No date')
  const clear = page.locator('.b54-more').filter({ hasText: '2020–2026 is on. 2 results have no date and are shown last' })
  await clear.click()
  await expect(rows).toHaveCount(5)

  const feedback = rows.filter({ hasText: 'Feedback timing' })
  await feedback.locator('button.d').click()
  const editor = page.getByRole('dialog', { name: 'Publication date' })
  await editor.getByLabel('Year').fill('2022')
  await editor.getByRole('button', { name: 'Save' }).click()
  await expect(feedback.locator('.d')).toContainText('2022')
  expect(await writes()).toEqual([{ path: '/kb/explore/findings/f0/publication', body: { year: 2022 } }])
})

import { expect, test } from './fixture'
import type { KbDatedMaterials, KbMaterialPublication } from '../src/types'
import { showMap, showPapers } from './navigate'
import { filterYears, showPublications } from './showPublications'

test('H1, H3 · an undated library stays visible, edits persist across Explore and Materials', async ({ page }) => {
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
  await page.locator('[data-rail=explore]').click()
  await showMap(page)
  const chart = page.locator('.x54-c')
  await expect(chart).toContainText('When you added them')
  await expect(chart.locator('circle.lib')).toHaveCount(titles.length)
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
  await chart.locator('circle.lib[data-id="' + source.material_id + '"]').press('Enter')
  await expect(editor).toContainText(source.title)
  await editor.getByLabel('Year').fill('2014')
  await editor.getByRole('button', { name: 'Save' }).click()
  await expect(editor).toHaveCount(0)
  expect(await stored()).toMatchObject({ year: 2014, origin: 'user' })
  await expect(chart).toContainText('No date · 3')

  await page.locator('[data-rail=materials]').click()
  const row = page.locator('.mt-row').filter({ hasText: source.title })
  await expect(row.locator('button.d')).toContainText('2014')
  await row.locator('button.d').click()
  await editor.getByRole('button', { name: 'Change' }).click()
  await editor.getByLabel('Year').fill('2016')
  await editor.getByRole('button', { name: 'Save' }).click()
  await expect(row.locator('button.d')).toContainText('2016')
  await row.click()
  const detail = page.locator('.m50p__dl button.d')
  await expect(detail).toContainText('2016')
  await detail.click()
  await editor.getByRole('button', { name: 'Change' }).click()
  await editor.getByRole('button', { name: 'It has no date, stop asking' }).click()
  await expect(detail).toHaveText('Set date')
  await expect(row.locator('button.d')).toBeEmpty()
  expect(await stored()).toMatchObject({ year: null, origin: 'user' })
  await page.locator('[data-rail=explore]').click()
  await showMap(page)
  await expect(chart).toContainText('No date · 4')
  await chart.locator('circle.lib[data-id="' + source.material_id + '"]').press('Enter')
  await expect(editor.getByRole('button', { name: 'Change' })).toBeVisible()
  await expect(editor).toContainText('You')
})

const dated = [
  { title: 'Exact year', year: 2006, weight: 1 },
  { title: 'Estimated year', year: 2019, guess: true },
  { title: 'Interval', year: 2015, yearEnd: 2021 },
]

test('H1, H3, H4 · estimates, intervals and undated results survive an explicit year filter', async ({ app, page }) => {
  const { log } = await showPublications(app, page, [
    ...dated, { title: 'Unknown document' },
    { title: 'Feedback timing', finding: true, checked: '2026-12-15T12:00:00Z' },
    { title: 'Memory models', finding: true, year: 2024, month: 3 },
    { title: 'Earlier work', finding: true, year: 2018 },
    { title: 'Working notes', finding: true },
    { title: 'Spacing in classrooms', finding: true, year: 2021, guess: true },
  ])
  await showMap(page)
  const chart = page.locator('.x54-c')
  const rows = page.locator('.x-row.x54-r')
  await expect(chart).toContainText('No date · 3')
  await expect(chart.locator('.non.lib')).toHaveCount(1)
  await expect(chart.locator('.non.find')).toHaveCount(2)
  await expect(chart.locator('.lib.est')).toHaveCount(1)
  await expect(chart.locator('.find.est')).toHaveCount(1)
  const band = chart.locator('line.band')
  expect(await band.evaluate(el => Number(el.getAttribute('x2')) > Number(el.getAttribute('x1')))).toBe(true)
  const guessed = chart.locator('circle.lib.est')
  await guessed.focus()
  await expect(chart.locator('.x54-say')).toContainText('about 2019, guessed from the text')
  expect((await log()).dates).toEqual([expect.objectContaining({ dates: { unknown: 'separate' } })])
  expect((await log()).index).toHaveLength(0)

  await showPapers(page)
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
  // The chart follows the same years.
  await showMap(page)
  await expect.poll(async () => (await log()).dates.at(-1)).toMatchObject({
    dates: { from_date: '2020-01-01', to_date: '2026-12-31', unknown: 'separate' },
  })
  await showPapers(page)
  const clear = page.locator('.b54-more').filter({ hasText: '2020–2026 is on. 2 results have no date and are shown last' })
  await clear.click()
  await expect(rows).toHaveCount(5)

  const feedback = rows.filter({ hasText: 'Feedback timing' })
  await feedback.locator('button.d').click()
  const editor = page.getByRole('dialog', { name: 'Publication date' })
  await editor.getByLabel('Year').fill('2022')
  await editor.getByRole('button', { name: 'Save' }).click()
  await expect(feedback.locator('.d')).toContainText('2022')
  expect((await log()).writes).toEqual([{ path: '/kb/explore/findings/f4/publication', body: { year: 2022 } }])
  await showMap(page)
  await expect(chart).toContainText('No date · 2')
})

test('H1, H2 · long shelf, explicit date indexing, Stop, and batches of 32', async ({ app, page }) => {
  const old = Array.from({ length: 103 }, (_, i) => ({ title: 'Archived item ' + (i + 1) }))
  const { log, release } = await showPublications(app, page, [...dated, ...old], { holdBatch: 1 })
  await showMap(page)
  const chart = page.locator('.x54-c')
  const job = page.locator('.x54-job')
  await expect(chart.locator('[aria-label="No date · 103"]')).toBeVisible()
  await expect(chart.locator('circle.non')).toHaveCount(0)
  await chart.locator('[aria-label="No date · 103"] .total').click()
  const shelf = page.getByRole('dialog', { name: 'No date' })
  await expect(shelf.locator('.x54-undated .t')).toHaveCount(60)
  await shelf.getByRole('button', { name: '43 more', exact: true }).click()
  await expect(shelf.locator('.x54-undated .t')).toHaveCount(103)
  await expect(shelf).toContainText('Archived item 103')
  await page.keyboard.press('Escape')
  await expect(shelf).toHaveCount(0)
  expect((await log()).dates).toHaveLength(2)
  expect((await log()).index).toHaveLength(0)

  await job.getByRole('button', { name: 'Find dates' }).click()
  await expect.poll(async () => (await log()).waiting).toBe(true)
  await expect(job).toContainText('Looking for dates')
  await expect(job.locator('small')).toHaveText('0 of 103 checked, 0 found')
  await expect(job.locator('progress')).toHaveAttribute('max', '103')
  await job.getByRole('button', { name: 'Stop' }).click()
  await release()
  await expect(job).toContainText('71 materials have no date')
  expect((await log()).index).toHaveLength(1)
  await job.getByRole('button', { name: 'Find dates' }).click()
  await expect(job).toContainText('Found 36 dates')
  const batches = (await log()).index
  expect(batches).toEqual([
    expect.objectContaining({ limit: 32 }), expect.objectContaining({ limit: 32 }),
    expect.objectContaining({ limit: 32, after_id: 'm66' }), expect.objectContaining({ limit: 32, after_id: 'm98' }),
  ])
  await job.getByRole('button', { name: 'See them' }).click()
  await expect(shelf).toContainText('Archived item 103')
})

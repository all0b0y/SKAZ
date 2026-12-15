import type { ElectronApplication, Page } from 'playwright'
import { CHANNELS } from '../../electron/channels'
import type { BridgeRequest, KbAreaMaterial, KbFinding, KbPublicationDate } from '../src/types'

export type PublicationSample = {
  title: string
  year?: number
  month?: number
  yearEnd?: number
  guess?: boolean
  added?: string
  checked?: string
  weight?: number
  finding?: boolean
  reason?: string
}

type Log = {
  dates: Array<unknown>
  index: Array<unknown>
  writes: Array<{ path: string; body: unknown }>
  waiting: boolean
}
declare global {
  var paperPublicationLog: Log
  var releasePublicationBatch: () => void
}

function publication(item: PublicationSample): KbPublicationDate {
  const { year, month, yearEnd, guess } = item
  return {
    year: year ?? null, month, year_end: yearEnd, date: null, guess, checked_at: item.checked,
    precision: !year ? 'unknown' : month ? 'month' : 'year',
    origin: !year ? 'unknown' : guess || yearEnd ? 'text' : 'crossref', evidence_url: null,
  }
}

// Offline data for the chart, long shelf and index progress. The smoke with
// text imports covers the real service separately, including persisted edits.
export async function showPublications(app: ElectronApplication, page: Page, items: Array<PublicationSample>,
  options: { holdBatch?: number; firstBatch?: number } = {}) {
  const materials: Array<KbAreaMaterial> = []
  const findings: Array<KbFinding> = []
  for (const [i, item] of items.entries()) {
    const pub = publication(item)
    const created_at = item.added ?? '2026-11-03T12:00:00Z'
    if (item.finding) {
      findings.push({
        id: 'f' + i, run_id: 'search', origin: { kind: 'search' }, relevance: item.weight ?? 0.5,
        channel: 'search', label: 'new', area_id: null, task_id: null, area_path: [], reason: item.reason ?? '',
        wiki_refs: Array.from({ length: Math.round((item.weight ?? 0) * 100) },
          (_, j) => ({ page_id: 'p' + j, title: 'Wiki page ' + j })),
        theses: [], cites_materials: [], shared_source_count: 0, repeat_hint: null, read_mark: null,
        material_id: null, text_available: 'unchecked', created_at,
        work: {
          id: 'work' + i, provider: 'crossref', provider_id: 'fixture' + i, doi: null, arxiv_id: null,
          title: item.title, authors: [], publication: pub, venue: null, publication_type: null, abstract: null,
          topic_ids: [], referenced_ids: [], cited_by_count: 0, locations: [],
          access: { paid: false, alternatives_checked: false, free_alternative_ids: [], suggestion_shown_at: null,
            recommendation: null, publisher_url: null },
        },
      })
    } else {
      materials.push({
        material_id: 'm' + i, kind: 'text', title: item.title, publication: pub, created_at,
        wiki_pages: Math.round((item.weight ?? 0.5) * 100), read_mark: null, repeat_status: 'not_checked',
        repeated_percent: null, repeats_source_titles: [], freshness_mark_ids: [],
      })
    }
  }
  await app.evaluate(({ ipcMain }, { channel, findings, materials, options }) => {
    const log: Log = { dates: [], index: [], writes: [], waiting: false }
    globalThis.paperPublicationLog = log
    const ok = { ok: true, status: 200 }
    const result = (data: unknown) => ({ ...ok, data })
    const missing = { ok: false, status: 404, detail: 'Outside the offline publication fixture' }
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (_event, input: BridgeRequest) => {
      const { path, method, body } = input
      if (path === '/kb/explore/findings') {
        return result({ groups: [{ findings }], origin_counts: { all: findings.length, search: findings.length },
          next_cursor: null, checked_at: null, covered_count: 0, full_text_key_hint_count: 0 })
      }
      if (path === '/kb/settings/science') {return result({ enabled: false })}
      if (path === '/kb/explore/map') {return result({ worth_closing: [] })}
      if (path === '/kb/paper/mentions') {return result({ chats: [], pages: [] })}
      if (path === '/kb/paper/explore/searches') {return result({ items: [], next_id: null })}
      if (!body || typeof body !== 'object') {return missing}
      if (method === 'POST' && path === '/kb/materials/by-publication') {
        log.dates.push(body)
        const start = 'cursor' in body ? Number(body.cursor ?? 0) : 0
        const end = start + ('limit' in body ? Number(body.limit) : 50)
        const batch = materials.slice(start, end)
        return result({ materials: batch.filter(m => m.publication.year !== null),
          unknown_date: batch.filter(m => m.publication.year === null),
          unknown_count: materials.filter(m => m.publication.year === null).length,
          next_cursor: end < materials.length ? String(end) : null })
      }
      if (method === 'POST' && path === '/kb/materials/publication-index') {
        log.index.push(body)
        const n = log.index.length
        if (options.holdBatch === n) {
          log.waiting = true
          await new Promise<void>(resolve => {globalThis.releasePublicationBatch = resolve})
          log.waiting = false
        }
        const left = materials.filter(m => !m.publication.year && !m.publication.checked_at)
        const batch = left.slice(0, n === 1 && options.firstBatch ? options.firstBatch : 32)
        const found = Math.ceil(batch.length / 2)
        for (const [i, m] of batch.entries()) {
          m.publication.checked_at = new Date().toISOString()
          if (i < found) {Object.assign(m.publication, { year: 2021, precision: 'year', origin: 'file' })}
        }
        const remaining = left.length - batch.length
        return result({ checked: batch.length, found, remaining, next_id: remaining ? batch.at(-1)?.material_id : null })
      }
      if (method === 'PUT' && path.endsWith('/publication') && 'year' in body && typeof body.year === 'number') {
        const finding = findings.find(f => path === '/kb/explore/findings/' + f.id + '/publication')
        if (!finding) {return missing}
        log.writes.push({ path, body })
        finding.work.publication = { year: body.year, date: null, precision: 'year', origin: 'user', evidence_url: null }
        return result(finding.work.publication)
      }
      return missing
    })
  }, { channel: CHANNELS.request, findings, materials, options })
  await page.locator('[data-rail=explore]').click()
  return {
    log: () => app.evaluate(() => globalThis.paperPublicationLog),
    release: () => app.evaluate(() => globalThis.releasePublicationBatch()),
  }
}

export async function filterYears(page: Page) {
  await page.getByRole('button', { name: 'Filter by year' }).click()
  await page.getByLabel('From year').fill('2020')
  await page.getByLabel('To year').fill('2026')
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
}

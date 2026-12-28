import type { ElectronApplication, Page } from 'playwright'
import { CHANNELS } from '../../electron/channels'
import type { BridgeRequest, KbFinding, KbPublicationDate } from '../src/types'
import { openFoundByChats } from './navigate'

export type PublicationSample = { title: string; year?: number; month?: number; guess?: boolean; checked?: string }

declare global {
  var paperPublicationWrites: Array<{ path: string; body: unknown }>
}

function publication({ year, month, guess, checked }: PublicationSample): KbPublicationDate {
  return {
    year: year ?? null, month, date: null, guess, checked_at: checked,
    precision: !year ? 'unknown' : month ? 'month' : 'year',
    origin: !year ? 'unknown' : guess ? 'text' : 'crossref', evidence_url: null,
  }
}

/** Papers that a chat found, with invented dates. The scenarios with text imports cover the real service. */
export async function showPublications(app: ElectronApplication, page: Page, items: Array<PublicationSample>) {
  const findings: Array<KbFinding> = items.map((item, i) => ({
    id: 'f' + i, run_id: 'chat-search', origin: { kind: 'chat' }, relevance: 0.5,
    channel: 'search', label: 'new', area_id: null, task_id: null, area_path: [], reason: '',
    wiki_refs: [], theses: [], cites_materials: [], shared_source_count: 0, repeat_hint: null, read_mark: null,
    material_id: null, text_available: 'unchecked', created_at: '2026-11-03T12:00:00Z',
    work: {
      id: 'work' + i, provider: 'crossref', provider_id: 'fixture' + i, doi: null, arxiv_id: null,
      title: item.title, authors: [], publication: publication(item), venue: null, publication_type: null, abstract: null,
      topic_ids: [], referenced_ids: [], cited_by_count: 0, locations: [],
      access: { paid: false, alternatives_checked: false, free_alternative_ids: [], suggestion_shown_at: null,
        recommendation: null, publisher_url: null },
    },
  }))
  await app.evaluate(({ ipcMain }, { channel, findings }) => {
    const writes: typeof globalThis.paperPublicationWrites = []
    globalThis.paperPublicationWrites = writes
    const ok = { ok: true, status: 200 }
    const result = (data: unknown) => ({ ...ok, data })
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_event, { path, method, body }: BridgeRequest) => {
      if (path === '/kb/explore/findings') {
        return result({ groups: [{ findings }], origin_counts: { all: findings.length, chat: findings.length },
          next_cursor: null, checked_at: null, covered_count: 0, full_text_key_hint_count: 0 })
      }
      if (path === '/kb/settings/science') {return result({ enabled: false })}
      if (path === '/kb/explore/topics') {return result({ items: [] })}
      if (path === '/kb/explore/overview') {return result({ papers: [], funnel: [] })}
      if (path === '/kb/paper/explore/searches') {return result({ items: [], next_id: null })}
      const finding = findings.find(f => path === '/kb/explore/findings/' + f.id + '/publication')
      if (method === 'PUT' && finding && body && typeof body === 'object' && 'year' in body && typeof body.year === 'number') {
        writes.push({ path, body })
        finding.work.publication = { year: body.year, date: null, precision: 'year', origin: 'user', evidence_url: null }
        return result(finding.work.publication)
      }
      return { ok: false, status: 404, detail: 'Outside the offline publication fixture' }
    })
  }, { channel: CHANNELS.request, findings })
  await openFoundByChats(page)
  return () => app.evaluate(() => globalThis.paperPublicationWrites)
}

export async function filterYears(page: Page) {
  await page.getByRole('button', { name: 'Filter by year' }).click()
  await page.getByLabel('From year').fill('2020')
  await page.getByLabel('To year').fill('2026')
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
}

import type { BbChatMessage, KbCitation } from '../types'
import { position } from './model'

export type CitationGroup = { materialId: string; number: number; rows: Array<KbCitation> }

// Keep the exact objects and order for the reader. A removed document still
// owns its number, and appending a passage never changes an earlier number.
export function groupCitations(rows: ReadonlyArray<KbCitation>): Array<CitationGroup> {
  const documents = new Map<string, CitationGroup>()
  for (const row of rows) {
    const materialId = row.material_id
    const group = documents.get(materialId)
    if (group) { group.rows.push(row) }
    else { documents.set(materialId, { materialId, number: documents.size + 1, rows: [row] }) }
  }
  return [...documents.values()]
}

export function citationRows(messages: ReadonlyArray<BbChatMessage>) {
  const rows: Array<KbCitation> = []
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'cite') { rows.push(part.citation) }
      if (part.type === 'connection') {for (const side of part.folders) {rows.push(side.citation)}}
      if (part.type === 'answer_block') {
        for (const source of part.sources) {
          if (source.type === 'cite') { rows.push(source.citation) }
        }
      }
    }
  }
  return rows
}

export function locationLabel(c: KbCitation) {
  return c.start_ms === null && c.page === null ? '' : position(c)
}

export function sameLocation(a: KbCitation | undefined, b: KbCitation) {
  return a?.material_id === b.material_id && position(a) === position(b) &&
    a.quote_status === b.quote_status && a.claim_status === b.claim_status
}

export function citedLocations(group: CitationGroup) {
  const locations = new Map<string, KbCitation>()
  for (const row of group.rows) {
    const label = locationLabel(row)
    if (row.available && label && !locations.has(label)) { locations.set(label, row) }
  }
  return [...locations.values()].sort((a, b) => (a.start_ms ?? a.page ?? 0) - (b.start_ms ?? b.page ?? 0))
}

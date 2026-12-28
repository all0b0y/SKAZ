import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { CanvasReader } from '../chats/canvas/document'
import { fake } from './fakes'

const cases = fake<Record<string, { body: string; ids?: Array<string>; error?: string }>>(JSON.parse(readFileSync('paper/src/chatAudit/parity.json', 'utf8')))

it('window preview and server agree', () => {
  const rows: Array<string> = []
  for (const [name, server] of Object.entries(cases)) {
    const doc = new CanvasReader().read(server.body, true)
    const ids = doc.components.map(c => c.id).sort()
    const same = server.error ? ids.length === 0 : JSON.stringify(ids) === JSON.stringify(server.ids)
    rows.push(`${same ? 'same' : 'DIFF'} ${name}: window=[${ids.join(',').slice(0, 60)}] issues=${doc.issues.length} | server=${server.error ?? '[' + server.ids!.join(',').slice(0, 60) + ']'}`)
  }
  expect(rows.filter(row => row.startsWith('DIFF'))).toEqual([])
})

import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { KbDataTableBlock } from '../../types'
import DataTable from './data_table'

function table(rows: KbDataTableBlock['rows'], heading = 'Срок') {
  const block: KbDataTableBlock = {
    kind: 'data_table', id: 'table', title: 'Сбережение по срокам', src: [0], agent: false,
    columns: [{ label: heading, kind: 'text' }, { label: 'Сбережение, %', kind: 'number' }], rows,
  }
  render(<DataTable block={block} refs={item => item.src?.[0] === 0 ? <span>[1]</span> : null}
    part={{ type: 'answer_block', id: 'part', state: 'ready', block, sources: [], hidden: 0,
      error: null, raw: null, beside: false, link: null, markdown: null }} />)
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const labels = () => screen.getAllByRole('cell').filter((_, i) => i % 2 === 0).map(cell => cell.textContent)

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('F3 sorts numbers and elapsed time in both directions without rewriting the answer', () => {
  const rows = [['1 день', 33.7], ['20 мин', 58.2], ['1 ч', 44.2]]
  table(rows)
  expect(labels()).toEqual(['1 день', '20 мин', '1 ч'])
  expect(screen.getByText('44,2').className).toBe('r')
  expect(screen.getAllByText('[1]')).toHaveLength(1)
  click('Срок')
  expect(labels()).toEqual(['20 мин', '1 ч', '1 день'])
  expect(screen.getByRole('columnheader', { name: 'Срок' }).getAttribute('aria-sort')).toBe('ascending')
  click('Срок')
  expect(labels()).toEqual(['1 день', '1 ч', '20 мин'])
  click('Сбережение, %')
  expect(labels()).toEqual(['1 день', '1 ч', '20 мин'])
  click('Сбережение, %')
  expect(labels()).toEqual(['20 мин', '1 ч', '1 день'])
  expect(rows[0]).toEqual(['1 день', 33.7])
})

it('F3 sorts text naturally and keeps equal numerical values stable', () => {
  table([['Item 10', 2], ['Item 2', 10], ['Item 3', 2]], 'Item')
  click('Item')
  expect(labels()).toEqual(['Item 2', 'Item 3', 'Item 10'])
  click('Сбережение, %')
  expect(labels()).toEqual(['Item 10', 'Item 3', 'Item 2'])
})

it('F3 downloads the displayed order and escapes spreadsheet formulas, quotes and delimiters', async () => {
  const create = vi.fn(() => 'blob:fixture')
  const revoke = vi.fn()
  let file: Blob | undefined
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL(value: Blob | MediaSource) {
      if ('type' in value) {file = value}
      return create()
    }
    static override revokeObjectURL = revoke
  })
  let anchor: HTMLAnchorElement | undefined
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    anchor = this
  })
  table([['=1+1', 8.4], ['two, "words"', -3], ['   @text', 0], ['+1', 1], ['-x', 4]], '=Header')
  click('Сбережение, %')
  vi.useFakeTimers()
  click('Download CSV')
  expect(download).toHaveBeenCalledTimes(1)
  expect(anchor?.download).toMatch(/\.csv$/)
  expect(anchor?.href).toBe('blob:fixture')
  expect(revoke).not.toHaveBeenCalled()
  vi.runOnlyPendingTimers()
  expect(revoke).toHaveBeenCalledWith('blob:fixture')
  vi.useRealTimers()
  if (!file) {throw new Error('Missing CSV file')}
  expect(file.type).toContain('text/csv')
  const reader = new FileReader()
  const content = new Promise<string>(resolve => {reader.onload = () => resolve(String(reader.result))})
  reader.readAsText(file)
  expect(await content).toBe([
    '"\'=Header","Сбережение, %"', '"two, ""words""",-3', '"\'   @text",0',
    '"\'+1",1', '"\'-x",4', '"\'=1+1",8.4', '',
  ].join('\r\n'))
})

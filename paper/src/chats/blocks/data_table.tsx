import { useMemo, useState } from 'react'
import { useCanvasLanguage } from '../canvas/state'
import { quantities } from '../numbers'
import type { BlockProps } from './types'

type Table = BlockProps<'data_table'>['block']
type Sort = { index: number; ascending: boolean }
const text = new Intl.Collator('ru', { numeric: true })

// F3's time labels use different units. Only use a common scale if the entire
// column contains durations, so ordinary text still sorts as text.
function minutes(value: string) {
  const match = /^(\d+(?:[.,]\d+)?)\s*(мин|ч|день|дня|дней)$/iu.exec(value)
  if (!match) {return undefined}
  const unit = match[2]?.toLowerCase()
  return Number(match[1]?.replace(',', '.')) * (unit === 'мин' ? 1 : unit === 'ч' ? 60 : 1440)
}

function orderedRows(rows: Table['rows'], sort: Sort | undefined) {
  const ordered = rows.map((cells, index) => ({ cells, index }))
  if (!sort) {return ordered}
  const values = rows.map(row => row[sort.index] ?? '')
  const scores = quantities(values) ?? values.map(value => typeof value === 'number' ? value : minutes(value))
  const numeric = scores.every(Number.isFinite)
  return ordered.sort(({ index: a }, { index: b }) => {
    const order = numeric ? Number(scores[a]) - Number(scores[b]) : text.compare(String(values[a]), String(values[b]))
    return sort.ascending ? order : -order
  })
}

function csvCell(value: string | number) {
  if (typeof value === 'number') {return String(value)}
  // Quoting alone does not prevent spreadsheet applications evaluating formulas.
  const prefix = /^\s*[=+@\-＝＋＠－]|^[\t\r\n]/u.test(value) ? "'" : ''
  return '"' + prefix + value.replaceAll('"', '""') + '"'
}

function downloadCsv(columns: Table['columns'], rows: Table['rows']) {
  const lines = [columns.map(column => column.label), ...rows].map(row => row.map(csvCell).join(','))
  const blob = new Blob(['\uFEFF', lines.join('\r\n'), '\r\n'], { type: 'text/csv;charset=utf-8' })
  const anchor = document.createElement('a')
  const url = URL.createObjectURL(blob)
  anchor.href = url
  anchor.download = 'data.csv'
  try {anchor.click()} finally {window.setTimeout(() => URL.revokeObjectURL(url), 2000)}
}

export default function DataTable({ block, refs }: BlockProps<'data_table'>) {
  const labels = [block.title, ...block.columns.map(c => c.label)].join(' ')
  const language = useCanvasLanguage(/\p{Script=Cyrillic}/u.test(labels) ? 'ru' : 'en')
  const number = useMemo(() => new Intl.NumberFormat(language, { maximumSignificantDigits: 17 }), [language])
  const [sort, setSort] = useState<Sort>()
  const rows = useMemo(() => orderedRows(block.rows, sort), [block.rows, sort])
  return <>
    <div className="b54-tw"><table aria-label={block.title ?? undefined}>
      <thead><tr>{block.columns.map((column, index) =>
        <th key={index} scope="col" className={column.kind === 'number' ? 'r' : undefined}
          aria-sort={sort?.index === index ? sort.ascending ? 'ascending' : 'descending' : undefined}>
          <button type="button" data-sort={index} style={{ fontWeight: 650 }}
            onClick={() => setSort(current => ({ index, ascending: current?.index !== index || !current.ascending }))}>
            {column.label}
          </button>
        </th>)}</tr></thead>
      <tbody>{rows.map(({ cells, index }) => <tr key={index}>
        {cells.map((cell, i) => <td key={i} className={typeof cell === 'number' ? 'r' : undefined}>
          {typeof cell === 'number' ? number.format(cell) : cell}
        </td>)}
      </tr>)}</tbody>
    </table></div>
    <div className="b54-leg">
      <button type="button" className="b54-more" style={{ margin: 0 }}
        onClick={() => downloadCsv(block.columns, rows.map(row => row.cells))}>Download CSV</button>
      <span className="sp" /><span>{refs(block)}</span>
    </div>
  </>
}

import { useState } from 'react'
import type { Hit } from './atlas'

export interface Row { hit: Hit; name: string; count: number; note?: boolean }
const FIRST = 8

/** A part of a card on the right: things to go to, the first few of them at once. */
export function Rows({ title, rows, choose }: { title: string; rows: ReadonlyArray<Row>; choose: (hit: Hit) => void }) {
  const [count, show] = useState(FIRST)
  if (!rows.length) {return null}
  return <>
    <h3>{title}</h3>
    {rows.slice(0, count).map(({ hit, name, count: links, note }) =>
      <button type="button" className="g54-ln" data-g={hit.id} key={hit.id} onClick={() => choose(hit)}>
        <i className={note ? 'm' : undefined} /><span className="t">{name}</span><small>{links}</small>
      </button>)}
    {rows.length > count && <button type="button" className="b54-more" onClick={() => show(count + FIRST)}>
      {rows.length - count} more
    </button>}
  </>
}

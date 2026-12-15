import { Fragment } from 'react'
import { go } from '../../core'
import type { BlockProps } from './types'

// r054, F7. Explore owns consent and search. A rendered gap alone never sends its query.
export default function Gaps({ block, refs }: BlockProps<'gaps'>) {
  return <dl className="b54-gl" style={{ gridTemplateColumns: 'minmax(0,1fr) max-content' }}>
    {block.items.map(item => <Fragment key={item.id}>
      <dt style={{ fontWeight: 450 }}>{item.text}{item.src.length > 0 && <> {refs(item)}</>}</dt>
      <dd><button type="button" className="btn ghost sm" onClick={() => go('explore', { q: item.query })}>
        Find sources
      </button></dd>
    </Fragment>)}
  </dl>
}

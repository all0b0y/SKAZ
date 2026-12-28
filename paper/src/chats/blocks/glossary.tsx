import { Fragment, useState } from 'react'
import type { BlockProps } from './types'

const preview = 8

export default function Glossary({ block, refs }: BlockProps<'glossary'>) {
  const [expanded, setExpanded] = useState(false)
  const terms = expanded ? block.terms : block.terms.slice(0, preview)
  const remaining = block.terms.length - terms.length
  return <>
    <dl className="b54-gl">{terms.map(term =>
      <Fragment key={term.id}>
        <dt>{term.term}</dt>
        <dd>{term.text} {refs(term)}</dd>
      </Fragment>
    )}</dl>
    {remaining > 0 && <button type="button" className="b54-more" onClick={() => setExpanded(true)}>
      {remaining} more {remaining === 1 ? 'term' : 'terms'}
    </button>}
  </>
}

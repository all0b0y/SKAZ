import type { BlockProps } from './types'

export default function Definition({ block, refs }: BlockProps<'definition'>) {
  const { term, also, definition, example } = block
  return <dl className="b54-df" style={{ margin: 0 }}>
    <dt>{term}{also.length > 0 && <small>also: {also.join(', ')}</small>}</dt>
    <dd>{definition.text} {refs(definition)}</dd>
    {example && <dd className="ex">{example.text} {refs(example)}</dd>}
  </dl>
}

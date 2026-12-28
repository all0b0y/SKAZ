import type { BlockProps } from './types'

export default function KeyNumbers({ block, refs }: BlockProps<'key_numbers'>) {
  return <div className="b54-kn">
    {block.numbers.map(item => <div key={item.id}>
      <strong>{item.value}{item.unit && <small>{item.unit}</small>}</strong>
      <span>{item.label} {refs(item)}</span>
    </div>)}
  </div>
}

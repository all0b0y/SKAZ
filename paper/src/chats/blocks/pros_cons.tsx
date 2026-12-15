import type { BlockProps } from './types'

export default function ProsCons({ block, refs }: BlockProps<'pros_cons'>) {
  const points = (items: typeof block.pros) => <ul>{items.map(item =>
    <li key={item.id}><span>{item.text} {refs(item)}</span></li>
  )}</ul>
  return <div className="b54-pc">
    <div><h5>For</h5>{points(block.pros)}</div>
    <div className="con"><h5>Against</h5>{points(block.cons)}</div>
  </div>
}

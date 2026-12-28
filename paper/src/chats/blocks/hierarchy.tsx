import type { ReactNode } from 'react'
import type { BlockProps } from './types'

export default function Hierarchy({ block, refs }: BlockProps<'hierarchy'>) {
  // The backend sends nodes in reading order. Each deeper run belongs to its preceding node.
  let index = 0
  function level(depth: number): ReactNode {
    const items: Array<ReactNode> = []
    while (index < block.nodes.length) {
      const node = block.nodes[index]
      if (!node || node.depth < depth) {break}
      index++
      const children = depth < 3 && (block.nodes[index]?.depth ?? 0) > depth
      items.push(<li key={node.id}>
        {depth === 0 ? <span>{node.text}</span> : node.text}
        {node.note && <small>{node.note}</small>} {refs(node)}
        {children && level(depth + 1)}
      </li>)
    }
    return <ul className={depth === 0 ? 'b54-hi' : undefined}>{items}</ul>
  }
  return level(0)
}

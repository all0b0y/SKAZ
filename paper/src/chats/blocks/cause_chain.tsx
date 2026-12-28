import type { BlockProps } from './types'

export default function CauseChain({ block, refs }: BlockProps<'cause_chain'>) {
  return <ol className="b54-cc">{block.nodes.map(node =>
    <li key={node.id}>
      {node.label && <small>{node.label}</small>}
      {node.text} {refs(node)}
    </li>
  )}</ol>
}

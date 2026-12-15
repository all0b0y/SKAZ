import type { BlockProps } from './types'

export default function ActionItems({ block, refs }: BlockProps<'action_items'>) {
  return <ul className="b54-ai">
    {block.tasks.map(item => <li key={item.id}>
      <div>{item.task} {refs(item)}</div>
      {item.owner_is_you ? <span className="you">You</span> : <span>{item.owner ?? 'Not said'}</span>}
      <span>{item.due ?? 'No date'}</span>
    </li>)}
  </ul>
}

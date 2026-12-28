import { sourceTitle } from './sourceTitle'
import type { BlockProps } from './types'

export default function Disagreement({ block, part, refs }: BlockProps<'disagreement'>) {
  return <div className="b54-ds">
    {block.sides.map(side => {
      const source = part.sources[side.src[0] ?? -1]
      return <div key={side.id}>
        <h5>{source ? sourceTitle(source) : side.agent ? 'Agent’s knowledge' : 'Source unavailable'}</h5>
        <p>{side.text} {refs(side)}</p>
      </div>
    })}
    {block.agree && <p className="agree">
      <b>{block.sides.length === 2 ? 'Both agree:' : 'They agree:'}</b> {block.agree.text} {refs(block.agree)}
    </p>}
  </div>
}

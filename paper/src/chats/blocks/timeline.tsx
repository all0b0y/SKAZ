import { position } from '../model'
import type { BlockProps } from './types'

export default function Timeline({ block, part, refs }: BlockProps<'timeline'>) {
  return <ol className="b54-tl">{block.events.map(event => {
    const source = part.sources[event.src[0] ?? -1]
    const when = event.when ?? (source?.type === 'cite' && typeof source.citation.start_ms === 'number' ? position(source.citation) : null)
    return <li key={event.id} className={when === null ? 'u' : undefined}>
      <time>{when ?? 'No date'}</time><i />
      <div>
        <b>{event.title}</b> {refs(event)}
        {event.text && <p>{event.text}</p>}
      </div>
    </li>
  })}</ol>
}

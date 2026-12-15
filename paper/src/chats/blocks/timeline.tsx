import type { BlockProps } from './types'

export default function Timeline({ block, refs }: BlockProps<'timeline'>) {
  return <ol className="b54-tl">{block.events.map(event =>
    <li key={event.id} className={event.when === null ? 'u' : undefined}>
      <time>{event.when ?? 'No date'}</time><i />
      <div>
        <b>{event.title}</b> {refs(event)}
        {event.text && <p>{event.text}</p>}
      </div>
    </li>
  )}</ol>
}

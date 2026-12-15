import { position } from '../model'
import { sourceTitle } from './sourceTitle'
import type { BlockProps } from './types'

export default function Quote({ block, part, refs }: BlockProps<'quote'>) {
  const { quote } = block
  const source = part.sources[quote.src[0] ?? -1]
  return <figure className="b54-q">
    <blockquote>«{quote.text}»</blockquote>
    <figcaption>
      {quote.who && <b>{quote.who}</b>}{quote.who && source && ' · '}
      {source && sourceTitle(source)}
      {source?.type === 'cite' && ', ' + position(source.citation)} {refs(quote)}
    </figcaption>
  </figure>
}

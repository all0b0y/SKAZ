import { openReader } from '../../core'
import type { KbBlockPageSource } from '../../types'
import type { BlockProps } from './types'

export default function ConceptCards({ block, part, refs }: BlockProps<'concept_cards'>) {
  return <div className="b54-cards">{block.cards.map(card => {
    const source = card.src.map(index => part.sources[index])
      .find((item): item is KbBlockPageSource => item?.type === 'page' && item.available)
    return <div key={card.id}>
      <b>{source
        ? <button type="button" onClick={() => openReader('wiki', source.page.id, source.block_id ?? undefined)}>{card.name}</button>
        : card.name} {refs(card)}</b>
      {card.text}
    </div>
  })}</div>
}

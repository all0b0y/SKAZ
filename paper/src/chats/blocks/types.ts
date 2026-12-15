import type { ReactNode } from 'react'
import type { KbAnswerBlockPart } from '../../types'

export type Block = NonNullable<KbAnswerBlockPart['block']>
export type Evidence = { src?: ReadonlyArray<number>; agent?: boolean }
export type BlockProps<K extends Block['kind']> = {
  block: Extract<Block, { kind: K }>
  part: KbAnswerBlockPart
  refs: (item: Evidence) => ReactNode
}

import type { KbAnswerBlockPart } from '../../types'

export function sourceTitle(source: KbAnswerBlockPart['sources'][number]) {
  switch (source.type) {
    case 'cite': return source.citation.material_title ?? 'Source unavailable'
    case 'page': return source.page.title
    case 'web': return source.title || source.site
  }
}

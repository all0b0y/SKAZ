import { lazy, Suspense } from 'react'
import { go } from '../../core'
import { AnimalLoader } from '../../shared/AnimalLoader'
import type { BlockProps } from './types'

const PageCrop = lazy(async () => ({ default: (await import('../../wiki/Figure')).PageCrop }))

export default function PageRegion({ block, part, refs }: BlockProps<'page_region'>) {
  const source = part.sources[block.src[0] ?? -1]
  const citation = source?.type === 'cite' ? source.citation : undefined
  const { material_id: id, page, box } = block
  const [x = -1, y = -1, w = 0, h = 0] = box
  if (!citation?.available || citation.material_id !== id || !/^mat-[a-zA-Z0-9-]+$/.test(id)
    || citation.page !== page || !Number.isSafeInteger(page) || page < 1
    || !Number.isSafeInteger(citation.seg) || citation.seg < 1
    || box.length !== 4 || !box.every(Number.isFinite) || x < 0 || y < 0
    || w <= 0 || h <= 0 || x+w > 1 || y+h > 1) {
    return <p className="t-meta">Source unavailable</p>
  }
  return <div className="b54-pgf">
    <div className="crop">
      <Suspense fallback={<span role="status"><AnimalLoader size="inline"/> Loading…</span>}>
        <PageCrop id={id} page={page} rect={{x,y,w,h}} full/>
      </Suspense>
    </div>
    <div className="cap"><span>{block.caption} {refs(block)}</span>
      <button type="button" className="btn sm" onClick={() => go('materials', {m:id,seg:citation.seg})}>
        Open the page
      </button>
    </div>
  </div>
}

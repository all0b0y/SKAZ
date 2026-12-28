import { layout } from './islands'
import type { LayoutInput } from './islands'

self.onmessage = ({ data }: MessageEvent<LayoutInput>) => {
  self.postMessage(layout(data))
}

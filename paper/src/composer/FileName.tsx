import { get, useData } from '../core'
import type { Material, Page } from '../materials/catalog'

export function FileName({ id }: { id:string }) {
  const material = useData('chat:file:'+id, () => get<Page<Material>>('/kb/paper/materials',{id,limit:1}))
  const file = material.data?.items.find(item => item.id === id)
  return <span title={id}>{file?.title ?? (material.loading ? 'Checking file…' : 'Unavailable file · '+id)}</span>
}

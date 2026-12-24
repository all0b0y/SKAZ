import { Icon } from '../core'
import { useQueue } from '../materials/queue'
import { FileChip } from './FileChip'
import { failedFile, loadingFile } from './files'
import type { Item } from './references'
import { fileProblems } from './Sources'
import type { buildInput, useSourcePreview } from './Sources'

type Props = {
  refs: Array<Item>; parts: ReturnType<typeof buildInput>; preview: ReturnType<typeof useSourcePreview>
  remove: (index: number) => void
}
/** What travels with the message: files as cards, library references as short labels. */
export function Attached({refs, parts, preview, remove}: Props) {
  const problems = fileProblems(parts, preview)
  // A recording becomes text in Materials first. Its card follows that work.
  const imports = useQueue()
  return <div className="cmp__mentions">{refs.map((item, i) => {
    const problem = problems.get(item.id)
    const work = item.file ? undefined : imports.find(row => row.id === item.id && row.stage === 'reading')
    if (item.file || (item.attachment && (problem || work))) {
      return <FileChip key={item.type + ':' + item.id} id={item.id} name={item.title} icon={item.icon} bytes={item.file?.size}
        picture={item.file?.kind === 'picture'} loading={loadingFile(item) || !!work} percent={work?.progress}
        bad={failedFile(item) || (!work && !!problem?.bad)} note={work ? work.info : item.file?.reason ?? problem?.text}
        remove={() => remove(i)}/>
    }
    return <span className="cmp-mention" key={item.type + ':' + item.id + ':' + !!item.attachment}><Icon name={item.icon}/>{item.title}
      <button type="button" data-act="mention-del" data-i={i} aria-label={'Remove ' + item.title}
        onClick={() => remove(i)}><Icon name="x"/></button></span>
  })}</div>
}

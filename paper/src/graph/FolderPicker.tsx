import { useState } from 'react'
import { get, Icon, Popover } from '../core'
import { INBOX, usePages } from '../materials/catalog'
import type { KbFolder } from '../types'

type Props = { libraryId: string; folder?: KbFolder; choose: (folder?: KbFolder) => void }

function FolderMenu({ libraryId, folder, choose, anchor, close }: Props & { anchor: HTMLElement; close: () => void }) {
  const { items, footer } = usePages<KbFolder>('folders:graph:' + libraryId, async after => {
    const rank = after?.id === INBOX ? 0 : after?.id === 'fld-explore' ? 1 : after?.system ? 2 : 3
    const rows = await get<Array<KbFolder>>('/kb/folders', {
      limit: 41, after_id: after?.id, after_key: after?.name, after_rank: after ? rank : undefined,
    })
    return { items: rows.slice(0, 40), more: rows.length > 40 }
  }, 'Loading folders…')
  return <Popover anchor={anchor} onClose={close} align="end" className="g54-folders" label="Folders" role="menu">
    {[undefined, ...items].map((item, index) =>
      <button key={item?.id ?? ''} className="mi" type="button" role="menuitemradio" autoFocus={!index}
        aria-checked={item?.id === folder?.id} onClick={() => { close(); choose(item) }}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {return}
          event.preventDefault()
          const rows = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]')
          if (rows) {rows[(index + rows.length + (event.key === 'ArrowDown' ? 1 : -1)) % rows.length]?.focus()}
        }}>
        <span className="t">{item?.name ?? 'All folders'}</span>
        {item?.id === folder?.id && <Icon name="check" className="ck" />}
      </button>)}
    {footer}
  </Popover>
}

export function FolderPicker({ libraryId, folder, choose }: Props) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  return <>
    <button type="button" className="chip" aria-haspopup="menu" aria-expanded={!!anchor}
      onClick={event => setAnchor(anchor ? null : event.currentTarget)}>
      <Icon name="folder" /><span>{folder?.name ?? 'All folders'}</span><Icon name="chevron-down" />
    </button>
    {anchor && <FolderMenu anchor={anchor} libraryId={libraryId} folder={folder} choose={choose} close={() => setAnchor(null)} />}
  </>
}

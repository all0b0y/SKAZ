import { useEffect, useState } from 'react'
import { Icon, report } from '../core'
import { AnimalLoader } from '../shared/AnimalLoader'
import { filePicture, isChatFile, PICTURE, saveFile } from './files'

const size = (n: number) => n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'
const extension = (name: string) => /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toUpperCase() ?? 'Attached'

function Picture({id, icon}: {id: string; icon: string}) {
  const [shown, show] = useState<{id: string; url: string | null}>()
  useEffect(() => {
    if (!isChatFile(id)) {return}
    let live = true
    void filePicture(id).then(url => {if (live) {show({id, url})}})
    return () => {live = false}
  }, [id])
  return shown?.id === id && shown.url ? <img src={shown.url} alt="" draggable={false}/> : <Icon name={icon}/>
}

export function SaveFile({id, name}: {id: string; name: string}) {
  const [state, set] = useState<'idle' | 'saving' | 'saved'>('idle')
  return <button type="button" className="cf__b" disabled={state !== 'idle'} aria-label={'Save ' + name + ' to Materials'}
    data-tip={state === 'saved' ? 'Saved to Materials' : 'Save to Materials'} onClick={() => {
      set('saving')
      void saveFile(id).then(() => set('saved'), (error: unknown) => {set('idle');report(error)})
    }}><Icon name={state === 'saved' ? 'check' : 'folder-plus'}/></button>
}

type Props = {
  id: string; name: string; icon: string; bytes?: number; picture?: boolean
  loading?: boolean; note?: string; bad?: boolean; percent?: number | null; remove?: () => void
}
/** One attached file: grey while it is read, then its picture or type. A problem is written on the file itself. */
export function FileChip({id, name, icon, bytes, picture, loading, note, bad, percent, remove}: Props) {
  const line = note ?? (loading ? 'Reading…' : [extension(name), bytes !== undefined && size(bytes)].filter(Boolean).join(' · '))
  return <span className="cf" data-state={loading ? 'loading' : bad ? 'bad' : undefined} aria-busy={loading || undefined}>
    <span className="cf__i" aria-hidden="true">{loading ? <AnimalLoader size="icon"/> : bad ? <Icon name="triangle-alert"/> :
      picture && PICTURE.test(name) ? <Picture id={id} icon={icon}/> : <Icon name={icon}/>}</span>
    <span className="cf__t" role={bad ? 'alert' : undefined}><b title={name}>{name}</b><small title={note}>{line}{loading && typeof percent === 'number' && ' ' + percent + '%'}</small></span>
    {!loading && !bad && isChatFile(id) && <SaveFile id={id} name={name}/>}
    {remove && <button type="button" className="cf__b" data-act="mention-del" aria-label={'Remove ' + name} onClick={remove}><Icon name="x"/></button>}
  </span>
}

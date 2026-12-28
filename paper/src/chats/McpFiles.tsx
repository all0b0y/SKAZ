import { useEffect, useState } from 'react'
import { report } from '../core'
import type { BbProductInteraction } from '../types'
import { capability } from './model'

type FileEntry = NonNullable<NonNullable<BbProductInteraction['mcp']>['files']>[number]

function Original({chatId, interactionId, file}: {chatId:string, interactionId:string, file:FileEntry}) {
  const [busy, setBusy] = useState(false)
  const [expired, setExpired] = useState(() => file.expiresAt <= Date.now())
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, file.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [file.expiresAt])
  const save = async () => {
    if (busy || expired) {return}
    setBusy(true)
    try {
      const reply = await capability({op:'product.saveFile', chatId, interactionId, fileId:file.id})
      if (reply.kind !== 'ok') {throw new Error('The original file is unavailable.')}
    } catch (error) {report(error)}
    finally {setBusy(false)}
  }
  return <div className="t-meta">
    <bdi>{file.name}</bdi> · {file.mime} · {file.size.toLocaleString()} bytes
    {file.truncated && ' · The agent received a shortened preview.'}
    {expired ? ' · Original expired' : file.unavailable ? ' · Original unavailable' : <>
      {' · Until ' + new Date(file.expiresAt).toLocaleTimeString() + ' or app restart '}
      <button className="btn ghost sm" type="button" onClick={() => void save()} disabled={busy}>Save original…</button>
    </>}
  </div>
}

export function McpFiles({chatId, items}: {chatId:string, items:ReadonlyArray<BbProductInteraction>}) {
  return <>{items.flatMap(item => item.mcp?.files?.map(file =>
    <Original key={file.id} chatId={chatId} interactionId={item.id} file={file}/>) ?? [])}</>
}

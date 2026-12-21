import { RF_KIND } from './reference'
import { AnimalLoader } from '../shared/AnimalLoader'
import { useEffect, useRef, useState } from 'react'
import { Dialog, get, Icon, report } from '../core'
import type { KbFilePart, KbLocalResultFile } from '../types'
import { chatPath } from './model'

// Limit the preview, including cells, before decoding a large table into DOM.
function csvPreview(bytes: Uint8Array) {
  const csv = new TextDecoder().decode(bytes.subarray(0, 64 * 1024))
  const rows: Array<Array<string>> = []
  let row: Array<string> = []
  let cell = ''
  let quoted = false
  for (let i = 0; i <= csv.length && rows.length < 12; i++) {
    const ch = csv[i]
    if (ch === '"') {
      if (quoted && csv[i + 1] === '"') { cell += '"'; i++ }
      else {quoted = !quoted}
    } else if (ch === undefined || !quoted && (ch === ',' || ch === '\n')) {
      if (row.length < 16) {row.push(cell.replace(/\r$/, '').slice(0, 256))}
      if (ch !== ',') {
        if (row.length > 1 || row[0]) {rows.push(row)}
        row = []
      }
      cell = ''
    } else {cell += ch}
  }
  return <div style={{ overflow: 'auto', maxHeight: '50vh' }}><table className="rf53-dlg__tab">
    <thead><tr>{rows[0]?.map((name, i) => <th key={i}>{name}</th>)}</tr></thead>
    <tbody>{rows.slice(1).map((cells, i) => <tr key={i}>{cells.map((value, j) => <td key={j}>{value}</td>)}</tr>)}</tbody>
  </table></div>
}

function download(name: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(new Blob([bytes.slice()], { type: 'application/octet-stream' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = Array.from(name, char => char.charCodeAt(0) < 32 || char === '/' || char === '\\' ? '_' : char).join('')
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 2000)
}

const kinds: Record<string, string> = RF_KIND

// Use the same message-scoped backend route for the tile, preview and download.
async function readFile(path: string, file: KbFilePart) {
  const result = await get<KbLocalResultFile>(path)
  if (result.id !== file.id || result.name !== file.name || result.size !== file.size || result.mime_type !== file.mime_type) {
    throw new Error('The result file has changed.')
  }
  if (result.data.length !== 4 * Math.ceil(result.size / 3)) {throw new Error('The result file is incomplete.')}
  const bytes = Uint8Array.from(atob(result.data), c => c.charCodeAt(0))
  if (bytes.length !== result.size) {throw new Error('The result file is incomplete.')}
  return {bytes, data:result.data}
}

// Bound both the transport and the decoded bitmap. A very small PNG can still
// declare an enormous canvas. Leave animated images for explicit preview too.
const thumbnailLimit = 256 * 1024
function canShowThumbnail(bytes: Uint8Array) {
  if (bytes.length < 33) {return false}
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0) !== 0x89_50_4e_47 || view.getUint32(4) !== 0x0d_0a_1a_0a
    || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49_48_44_52) {return false} // PNG, IHDR
  const width = view.getUint32(16), height = view.getUint32(20)
  if (!width || !height || width > 4096 || height > 4096 || width * height > 4_194_304) {return false}
  for (let offset = 33; offset + 12 <= bytes.length; offset += view.getUint32(offset) + 12) {
    const type = view.getUint32(offset + 4)
    if (type === 0x61_63_54_4c) {return false} // acTL
    if (type === 0x49_44_41_54) {return true} // IDAT
  }
  return false
}

function PngThumbnail({path, file}: {path: string; file: KbFilePart}) {
  const tile = useRef<HTMLSpanElement>(null)
  const [src, setSrc] = useState<string | null>()
  useEffect(() => {
    if (!tile.current || src !== undefined || typeof IntersectionObserver === 'undefined') {return}
    let active = true
    const observer = new IntersectionObserver(entries => {
      if (!active || !entries.some(entry => entry.isIntersecting)) {return}
      observer.disconnect()
      void readFile(path, file).then(({bytes, data}) => {
        if (active) {setSrc(canShowThumbnail(bytes) ? 'data:image/png;base64,' + data : null)}
      }).catch(() => {
        // The ordinary file tile remains usable. Explicit actions report errors.
        if (active) {setSrc(null)}
      })
    })
    observer.observe(tile.current)
    return () => {active = false; observer.disconnect()}
  }, [path, file, src])
  return <span ref={tile} className={src ? 'rf53__thumb' : 'rf53__tile'} aria-hidden="true">
    {src ? <img src={src} width={40} height={40} decoding="async" alt="" style={{objectFit:'contain'}}
      onError={() => setSrc(null)} /> : <b>PNG</b>}
  </span>
}

export default function ResultFile({ file, chatId, messageId }: { file: KbFilePart; chatId: string; messageId: string }) {
  const [preview, setPreview] = useState<{ bytes: Uint8Array; png?: string }>()
  const [busy, setBusy] = useState(false)
  const ext = file.name.split('.').at(-1)?.toLowerCase() ?? ''
  const png = ext === 'png' && file.mime_type === 'image/png'
  const path = chatPath(chatId) + '/messages/' + encodeURIComponent(messageId) + '/files/' + encodeURIComponent(file.id)
  const description = (kinds[ext] ?? 'File') + ' · ' + (file.size < 1024 ? file.size + ' B' : Math.ceil(file.size / 1024) + ' KB')
  async function read(show: boolean) {
    if (busy) {return}
    setBusy(true)
    try {
      const {bytes, data} = await readFile(path, file)
      if (show) {setPreview({ bytes, png: png ? 'data:image/png;base64,' + data : undefined })}
      else {download(file.name, bytes)}
    } catch (error) { report(error) } finally { setBusy(false) }
  }
  return <div className="rf53" role="group" aria-label={'Result file ' + file.name} aria-busy={busy}>
    {png && Number.isSafeInteger(file.size) && file.size >= 33 && file.size <= thumbnailLimit
      ? <PngThumbnail key={path + ':' + file.size} path={path} file={file} />
      : <span className="rf53__tile" aria-hidden="true"><b>{ext.slice(0, 5).toUpperCase()}</b></span>}
    <span className="rf53__t"><b>{file.name}</b><small>{busy && <><AnimalLoader size="icon"/> </>}{description}</small></span>
    <span className="rf53__a">
      {(png || ext === 'csv') && <button type="button" className="x-note__a" disabled={busy} onClick={() => void read(true)}>Preview</button>}
      <button type="button" className="x-note__a" disabled={busy} onClick={() => void read(false)}>Download</button>
    </span>
    {preview && <Dialog title={file.name} className="rf53-dlg" custom onClose={() => setPreview(undefined)}>
      <header className="rf53-dlg__h"><div><h3>{file.name}</h3><small>{description} · made by the agent in this chat</small></div>
        <button type="button" className="ib" aria-label="Close" onClick={() => setPreview(undefined)}><Icon name="x" /></button>
      </header>
      {preview.png ? <div className="rf53-dlg__img"><img src={preview.png} alt={file.name} style={{ maxWidth: '100%', maxHeight: '50vh' }} /></div>
        : csvPreview(preview.bytes)}
      <footer className="rf53-dlg__f"><span>Opens from the agent’s result. Nothing is added to your library.</span>
        <button type="button" className="btn fill sm" onClick={() => download(file.name, preview.bytes)}><Icon name="download" />Download</button></footer>
    </Dialog>}
  </div>
}

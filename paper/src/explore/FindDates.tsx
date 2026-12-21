import { useEffect, useRef, useState } from 'react'
import { invalidate, report, send } from '../core'
import { AnimalLoader } from '../shared/AnimalLoader'
import type { KbPublicationIndexBatch } from '../types'

type Counts = { pending: number; unknown: number }
type Progress = { checked: number; total: number; found: number; finished?: Counts }

function pause(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const resume = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', resume)
      resolve()
    }
    const timer = setTimeout(resume, 500)
    signal.addEventListener('abort', resume)
  })
}

export function FindDates({ stats, see }: { stats?: Counts; see: () => void }) {
  const pending = stats?.pending ?? 0
  const [job, setJob] = useState<Progress>()
  const active = useRef<AbortController>()
  useEffect(() => () => {
    active.current?.abort()
    active.current = undefined
  }, [])

  async function start() {
    if (active.current || !stats || !pending) {return}
    const task = new AbortController()
    active.current = task
    const seen = new Set<string>()
    let after: string | null = null
    let total = pending, checked = 0, found = 0
    setJob({ checked, total, found })
    try {
      while (!task.signal.aborted) {
        const batch: KbPublicationIndexBatch = await send('POST', '/kb/materials/publication-index',
          after ? { limit: 32, after_id: after } : { limit: 32 })
        if (task.signal.aborted) {break}
        checked += batch.checked
        found += batch.found ?? 0
        total = batch.remaining === undefined ? Math.max(total, checked) : checked + batch.remaining
        after = batch.next_id
        setJob({ checked, total, found, finished: after ? undefined : stats })
        if (!after) {break}
        if (seen.has(after)) {throw new Error('The date search could not continue.')}
        seen.add(after)
        await pause(task.signal)
      }
    } catch (error) {
      if (!task.signal.aborted) {setJob(undefined); report(error)}
    } finally {
      if (active.current === task) {
        if (task.signal.aborted) {setJob(undefined)}
        active.current = undefined
      }
      invalidate('materials:explore:radar:')
      invalidate('materials:paper:')
      invalidate('materials:reader:')
    }
  }

  if (job && !job.finished) {
    return <div className="x54-job" role="status">
      <AnimalLoader size="inline"/>
      <span>Looking for dates<br /><small>{job.checked} of {job.total} checked, {job.found} found</small></span>
      <progress max={Math.max(1, job.total)} value={job.checked} />
      <button type="button" className="btn ghost sm" onClick={() => active.current?.abort()}>Stop</button>
    </div>
  }
  // The last response precedes the new shelf. Keep the receipt in that gap.
  if (job?.finished && (!pending || stats === job.finished)) {
    const unknown = stats && stats !== job.finished ? stats.unknown : Math.max(0, job.finished.unknown - job.found)
    return <div className="x54-job" role="status">
      <span>Found {job.found} {job.found === 1 ? 'date' : 'dates'}<br />
        <small>{unknown > 0 && (unknown === 1 ? '1 material stays' : unknown + ' materials stay') + ' without one. '}Nothing more to do.</small>
      </span>
      {unknown > 0 && <button type="button" className="btn ghost sm" onClick={see}>See them</button>}
    </div>
  }
  return pending ? <div className="x54-job">
    <span>{pending === 1 ? '1 material has' : pending + ' materials have'} no date<br />
      <small>SKAZ can look in the file, on the web page and in open catalogues.</small>
    </span>
    <button type="button" className="btn sm" onClick={() => void start()}>Find dates</button>
  </div> : null
}

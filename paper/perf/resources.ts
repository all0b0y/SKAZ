import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { ElectronApplication } from 'playwright'

type Sample = (metric: string, value: number) => void
type Group = {cpu_ms: number, mb: number, count: number, measured:number, footprint:number, idle:number, interrupt:number}
const groupNames = ['window','main','backend','workers','bb','agents','total'] as const
type Snapshot = {
  groups: Record<typeof groupNames[number], Group>
  elapsed: number
  psutil: boolean
}

function isSnapshot(value:unknown): value is Snapshot {
  if (!value || typeof value !== 'object') {return false}
  if ('error' in value && typeof value.error === 'string') {throw new Error(value.error)}
  if (!('elapsed' in value && Number.isFinite(value.elapsed) && 'psutil' in value &&
    typeof value.psutil === 'boolean' && 'groups' in value && value.groups && typeof value.groups === 'object')) {return false}
  const groups = Object.entries(value.groups)
  return groupNames.every(name => {
    const group:unknown = groups.find(([id]) => id === name)?.[1]
    return typeof group === 'object' && group !== null && 'cpu_ms' in group && 'mb' in group && 'count' in group &&
      Number.isFinite(group.cpu_ms) && Number.isFinite(group.mb) && Number.isInteger(group.count) &&
      'measured' in group && Number.isInteger(group.measured) && 'footprint' in group && Number.isFinite(group.footprint) &&
      'idle' in group && Number.isInteger(group.idle) && 'interrupt' in group && Number.isInteger(group.interrupt)
  })
}

/** One external observer for one disposable run. Never schedule sampling on the renderer. */
function startReader() {
  const local = resolve('backend/.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  const fallback = process.platform === 'win32' ? 'python' : 'python3'
  const child = spawn(existsSync(local) ? local : fallback, ['-I', '-u', resolve('paper/perf/resources.py')], {
    stdio:['pipe','pipe','ignore'], windowsHide:true,
  })
  const output = createInterface({input:child.stdout})
  const lines = output[Symbol.asyncIterator]()
  let failed = false
  const stop = () => {
    output.close()
    child.stdin.end()
    if (child.exitCode === null && !child.killed) {child.kill()}
  }
  const fail = () => { failed = true; output.close() }
  child.on('error', fail)
  child.stdin.on('error', fail)
  async function read(app: ElectronApplication) {
    const metrics = await app.evaluate(({app}) => ({
      root: process.pid,
      electron: app.getAppMetrics().map(p => ({
        pid:p.pid, type:p.type, born:p.creationTime, cpu:p.cpu.cumulativeCPUUsage,
        mb:p.memory.workingSetSize / 1024, wakeups:p.cpu.idleWakeupsPerSecond,
      })),
    }))
    if (failed || !child.stdin.writable) {throw new Error('Resource observer is not running.')}
    child.stdin.write(JSON.stringify(metrics) + '\n')
    const timeout = setTimeout(stop, 10_000)
    try {
      const row = await lines.next()
      if (row.done || failed) {throw new Error('Resource observer exited before returning a sample.')}
      const point:unknown = JSON.parse(row.value)
      if (!isSnapshot(point)) {throw new Error('Invalid resource sample.')}
      const wakeups = {window:0, main:0}
      for (const p of metrics.electron) {
        const bucket = ['GPU','Tab','Renderer'].includes(p.type) ? 'window' : 'main'
        wakeups[bucket] += p.wakeups
      }
      const gpu = metrics.electron.filter(p=>p.type === 'GPU').reduce((n,p)=>n+p.mb,0)
      const renderer = metrics.electron.filter(p=>['Tab','Renderer'].includes(p.type)).reduce((n,p)=>n+p.mb,0)
      return {...point,wakeups,gpu,renderer}
    } finally { clearTimeout(timeout) }
  }
  return {read,stop}
}

/**
 * CPU percentages are per logical core, derived from cumulative CPU time deltas.
 * Report raw samples. The scenario runner owns aggregation and threshold policy.
 */
export async function monitor(
  app: ElectronApplication, metric: string, work: () => Promise<void>, sample: Sample,
): Promise<void> {
  const reader = startReader()
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = Promise.resolve()
  let issue: Error | undefined
  try {
    const first = await reader.read(app)
    const begin = performance.now()
    let last = begin
    let finalMb = first.groups.window.mb
    let intervals = 0
    const emit = (key: string, value: number) => { sample(metric + '.' + key, value) }
    emit('observer.psutil', Number(first.psutil))
    async function tick() {
      const point = await reader.read(app)
      if (!(point.elapsed > 0)) {throw new Error('Missing elapsed time for resource sample.')}
      last = performance.now()
      intervals++
      finalMb = point.groups.window.mb
      emit('interval_ms', point.elapsed * 1000)
      emit('renderer.mb', point.renderer)
      emit('gpu.mb', point.gpu)
      for (const [group, data] of Object.entries(point.groups)) {
        emit(group + '.cpu', data.cpu_ms / (10 * point.elapsed))
        emit(group + '.cpu_ms', data.cpu_ms)
        emit(group + '.mb', data.mb)
        emit(group + '.count', data.count)
        // Keep RSS as the primary series. Show Darwin's physical footprint
        // separately, and never report a partial sample as a zero wakeup rate.
        if (data.count > 0 && data.measured === data.count) {
          emit(group + '.footprint_mb', data.footprint)
          emit(group + '.pkg_idle_per_s', data.idle / point.elapsed)
          emit(group + '.interrupt_per_s', data.interrupt / point.elapsed)
          if (group === 'total' && metric === 'C01') {sample('C13.idle_per_s', data.idle / point.elapsed)}
        }
      }
      if (process.platform !== 'win32') {
        emit('window.wakeups', point.wakeups.window)
        emit('main.wakeups', point.wakeups.main)
      }
    }
    function arm() {
      const due = begin + (Math.floor((performance.now() - begin) / 1000) + 1) * 1000
      timer = setTimeout(() => {
        pending = tick().then(() => { if (!finished) {arm()} }, (error:unknown) => { issue = new Error('Failed to sample resources.', {cause:error}) })
      }, Math.ceil(due - performance.now()))
    }
    arm()
    try { await work() }
    finally {
      finished = true
      clearTimeout(timer)
      await pending
    }
    if (issue) {throw issue}
    // Include a final partial interval for sub-second actions and near-period boundaries.
    if (!intervals || performance.now() - last >= 500) {await tick()}
    if (metric.startsWith('M01') && first.groups.window.mb > 0) {
      emit('window.initial_mb', first.groups.window.mb)
      emit('window.final_mb', finalMb)
      emit('window.growth_pct', 100 * (finalMb / first.groups.window.mb - 1))
    }
  } finally { reader.stop() }
}

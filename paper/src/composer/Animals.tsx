import { memo, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Popover, report, setLook, toast, useLook } from '../core'

import { SPECIES, ORDER as order, SIZES as sizes, COUNTS as counts, SIZE_L, COUNT_L, SCENE_L } from './species.js'

const segments = {
  'zoo-scene': { key: 'zooScene', act: 'z9-scene', label: 'Where they live', options: SCENE_L },
  'zoo-size': { key: 'zooSize', act: 'z9-size', label: 'Animal size', options: SIZE_L },
  'zoo-count': { key: 'zooCount', act: 'z9-count', label: 'How many animals', options: COUNT_L },
} as const

const selected = (ids: Array<string>) => ids.some(k => order.includes(k)) ? order.filter(k => ids.includes(k)) : order

export function AnimalsOptions({ row }: {row: 'zoo-on' | 'zoo' | keyof typeof segments}) {
  const look = useLook()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (row !== 'zoo') {return}
    const element = ref.current
    let cancelled = false
    void import('./zoo.js').then(({ thumbs }) => {
      if (element && !cancelled) {thumbs(element, look.theme === 'dark')}
    }).catch(report)
    return () => { cancelled = true }
  }, [look.theme, row])
  if (row === 'zoo-on') {return <button type="button" className="switch" role="switch" data-act="z9-on"
    aria-checked={look.animals} aria-label="Show animals throughout SKAZ" onClick={() => setLook({ animals: !look.animals })} />}
  const current = selected(look.zoo)
  const toggle = (id: string) => {
    const next = order.filter(k => k === id ? !current.includes(k) : current.includes(k))
    if (next.length) {setLook({ zoo: next })}
    else {toast('One kind of animal stays on the sheet')}
  }
  if (row === 'zoo') {return <div ref={ref} className="z9-chips" role="group" aria-label="Which animals">
    {order.map(id => <button type="button" key={id} className="z9-sp" data-act="z9-sp"
      data-k={id} aria-pressed={current.includes(id)} disabled={!look.animals} onClick={() => toggle(id)}>
      <canvas data-zoo-th={id} aria-hidden="true"/><span>{SPECIES[id]?.label}</span></button>)}
  </div>}
  const { key, act, label, options } = segments[row]
  return <div className="z9-seg" role="radiogroup" aria-label={label}>
    {options.map(([value, name]) =>
      <button type="button" key={value} role="radio" data-act={act} data-v={value}
        disabled={!look.animals} aria-checked={value === look[key]} onClick={() => setLook({ [key]: value })}>{name}</button>)}
  </div>
}

export const Animals = memo(function Animals() {
  const stage = useRef<HTMLDivElement>(null)
  const look = useLook()
  const [anchor, open] = useState<HTMLElement | null>(null)
  const ids = selected(look.zoo).join(',')
  useEffect(() => {
    const sheet = stage.current
    const home = sheet?.parentElement
    if (!sheet || !home || !look.animals) {return}
    const ctrl = new AbortController()
    void import('./zoo.js').then(({ mount }) => {
      if (ctrl.signal.aborted) {return}
      const zoo = mount(home, {
        on: true, species: ids.split(','), size: Object.hasOwn(sizes, look.zooSize) ? look.zooSize : 'm',
        count: Object.hasOwn(counts, look.zooCount) ? look.zooCount : 'some',
        pond: look.zooScene !== 'sheet',
      }, look.motion === 'calm', ctrl.signal)
      if (import.meta.env.MODE === 'test' && zoo) {
        Object.defineProperty(sheet, 'zooStats', {value:() => zoo.stats(), configurable:true})
        ctrl.signal.addEventListener('abort', () => {Reflect.deleteProperty(sheet, 'zooStats')})
      }
    }).catch(report)
    return () => ctrl.abort()
  }, [look.animals, ids, look.zooCount, look.zooSize, look.zooScene, look.motion, look.theme, look.accent, look.base])
  return <>
    <div className="h8-stage h8-zoo" aria-hidden="true" ref={stage}/>
    <button type="button" className="z9-open" data-act="z9-open" aria-haspopup="dialog" aria-expanded={!!anchor}
      onClick={e => open(anchor ? null : e.currentTarget)}>Animals</button>
    {anchor && <Popover className="z9w" anchor={anchor} side="top" onClose={() => open(null)}>
      <div className="z9" role="dialog" aria-label="Animals">
        <div className="z9__on"><span className="z9__h">Show animals throughout SKAZ</span><AnimalsOptions row="zoo-on"/></div>
        <div className="z9__opts" data-off={!look.animals ? '' : undefined}>
          <AnimalsOptions row="zoo"/>
          <div className="z9__row"><span>Where they live</span><AnimalsOptions row="zoo-scene"/></div>
          <div className="z9__row"><span>Size</span><AnimalsOptions row="zoo-size"/></div>
          <div className="z9__row"><span>How many</span><AnimalsOptions row="zoo-count"/></div>
          <p className="z9__hint">Click an animal and it falls apart into its cells. Hold the cursor still and a butterfly lands{look.zooScene === 'sheet' ? '' : ', or a koi comes up in the water'}. Once in a while SKAZ itself flies by.</p>
        </div>
      </div>
    </Popover>}
  </>
})

interface PerchProps { kind?: string, cell?: number, size?: number, seed?: number, className?: string, style?: CSSProperties }

// Other screens get a still resting pose. A short lift on hover costs nothing between interactions.
export const Perch = memo(function Perch({ kind, size = 13, cell = 5, seed = 1, className, style }: PerchProps) {
  const look = useLook()
  const ref = useRef<HTMLSpanElement>(null)
  const available = selected(look.zoo)
  const k = kind && available.includes(kind) ? kind : available[0] ?? 'butterfly'
  useEffect(() => {
    const host = ref.current
    if (!host || !look.animals) {return}
    const ctrl = new AbortController()
    void import('./zoo.js').then(({ mountPerch }) => {
      if (!ctrl.signal.aborted) {mountPerch(host,k,look.theme === 'dark',look.motion === 'calm',ctrl.signal)}
    }).catch(report)
    return () => ctrl.abort()
  }, [k, cell, size, seed, look.theme, look.motion, look.animals])
  if (!look.animals) {return null}
  return <span className={className} style={style} data-perch={kind || 'auto'} data-size={size} data-cell={cell} data-seed={seed}
    aria-hidden="true" data-perched="1" data-k={k} ref={ref}/>
})

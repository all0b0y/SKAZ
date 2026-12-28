import {useEffect,useRef,useState} from 'react'
import {AnimalLoader} from './AnimalLoader'
import type {Look} from './state'
import './pondStart.css'

/** As long as the fade in pondStart.css. */
export const FADE_MS = 420
type Props = {
  /** The library is not open yet. */
  waiting:boolean
  look:Pick<Look,'animals'|'theme'|'motion'|'zoo'|'zooScene'>
}

/** What SKAZ shows until the library is open. Without animals or without the pond it is the ordinary loader. */
export function PondStart({waiting,look}:Props) {
  const moving = look.motion==='full'
  const [shown,setShown] = useState(waiting)
  if (waiting && !shown) {setShown(true)}
  if (!waiting && shown && !moving) {setShown(false)}
  useEffect(()=>{
    if (waiting || !shown) {return}
    const timer = window.setTimeout(()=>setShown(false),FADE_MS)
    return ()=>window.clearTimeout(timer)
  },[waiting,shown])
  if (!look.animals || look.zooScene==='sheet') {
    return waiting ? <AnimalLoader size="page" aria-label="Loading SKAZ" eager/> : null
  }
  return shown ? <Pond leaving={!waiting} dark={look.theme==='dark'} moving={moving} zoo={look.zoo.join(',')}/> : null
}

function Pond({leaving,dark,moving,zoo}:{leaving:boolean,dark:boolean,moving:boolean,zoo:string}) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(()=>{
    const node = host.current
    if (!node) {return}
    const controller = new AbortController()
    void import('./pondScene').then(({mountPond})=>{
      if (!controller.signal.aborted) {mountPond(node,{dark,moving,zoo:zoo ? zoo.split(',') : []},controller.signal)}
    }).catch(()=>{ /* The name of the state stays for a screen reader, the sheet stays empty. */ })
    return ()=>controller.abort()
  },[dark,moving,zoo])
  return <div ref={host} className="pond-start" role={leaving ? undefined : 'status'} aria-label={leaving ? undefined : 'Loading SKAZ'}
    aria-hidden={leaving || undefined} data-leaving={leaving || undefined}/>
}

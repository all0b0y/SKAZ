import {createContext, useContext, useEffect, useRef} from 'react'
import type {Look} from './state'
import {animals,chooseAnimal} from './animalMotion'
import type {Animal,LoaderSize} from './animalMotion'
import './animalLoader.css'

type Appearance = Pick<Look,'animals'|'theme'|'motion'|'zoo'>
export const LoaderAppearance = createContext<Appearance | null>(null)
type Props = {
  size:LoaderSize
  label?:string
  'aria-label'?:string
  eager?:boolean
}
let previous:Animal | undefined
const importArtwork = () => import('./animalScene')
let artwork:ReturnType<typeof importArtwork> | undefined

function loadArtwork() {
  artwork ??= importArtwork().catch((error:unknown)=>{
    artwork = undefined
    throw error
  })
  return artwork
}

function pick(pool:Array<string>,boot:boolean) {
  let last:string | undefined = previous
  if (boot) {
    try {last = localStorage.getItem('paper.bootAnimal') ?? last} catch { /* Private storage. */ }
  }
  previous = chooseAnimal(pool,last,Math.random())
  if (boot) {
    try {localStorage.setItem('paper.bootAnimal',previous)} catch { /* Keep the in-memory choice. */ }
  }
  return previous
}

/** Compact loaders accompany a label or a named control. Larger ones are the status itself. */
export function AnimalLoader({size,label,eager=false,'aria-label':name}:Props) {
  const look = useContext(LoaderAppearance)
  const canvas = useRef<HTMLCanvasElement>(null)
  const choice = useRef<Animal | undefined>(undefined)
  const enabled = look?.animals ? (look.zoo.length ? look.zoo : animals).join(',') : ''
  const dark = look?.theme==='dark'
  const animate = look?.motion==='full'
  const compact = size==='inline' || size==='icon'
  useEffect(()=>{
    const node = canvas.current
    if (!node || !enabled) {return}
    const controller = new AbortController()
    const start = () => {
      void loadArtwork().then(({mountScene})=>{
        if (controller.signal.aborted) {return}
        const pool = enabled.split(',')
        if (!choice.current || !pool.includes(choice.current)) {
          choice.current = pick(pool,eager)
        }
        mountScene(node,choice.current,dark,animate,controller,size)
      }).catch(()=>{
        // Keep the CSS indicator if the optional artwork or canvas is unavailable.
        controller.abort()
      })
    }
    const immediate = eager || !!choice.current
    const delay = immediate ? undefined : window.setTimeout(start,120)
    if (immediate) {start()}
    return ()=>{
      window.clearTimeout(delay)
      controller.abort()
    }
  },[enabled,dark,animate,eager,size])
  return <span className="animal-loader" data-size={size} data-eager={eager || undefined}
    role={compact ? undefined : 'status'} aria-label={compact ? undefined : name ?? label ?? 'Loading'}
    aria-hidden={compact || undefined}>
    <span className="animal-loader__stage" aria-hidden="true"><canvas ref={canvas}
      width={size==='icon' ? 54 : compact ? 144 : 336} height={size==='icon' ? 54 : compact ? 96 : 224}/></span>
    {!compact && label && <span>{label}</span>}
  </span>
}

/** Used only while a user-initiated dialog module is still on its way. */
export function LoadingOverlay() {
  return <span className="animal-overlay"><AnimalLoader size="panel"/></span>
}

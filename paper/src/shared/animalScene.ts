import {sprite} from '../composer/zoo'
import {poses} from './animalMotion'
import type {Animal,LoaderSize} from './animalMotion'
import {isPageHidden} from './visibility'

// A resting red-crowned crane. The flying sprite in the composer is a top view.
const crane = [
  '                 rrr',
  '                wrrrk',
  '               swkkkkoooo',
  '               wkkkkooooooooo',
  '               wkk    ooo',
  '               swk',
  '                wkk',
  '                swkk',
  '                 wkk',
  '                 wkk',
  '                swkk',
  '        sssss  swwk',
  '      sswwwwwsswwkk',
  '     swwwwwwwwwwwk',
  '    gwwwwwwwwwwwws',
  '   kgswwwwwwwwwss',
  '  kkggsswwwwsssg',
  ' kkkgkgssssssgg',
  'kkkgk  gggggg',
  'kk k    k   k',
  'k       k   k',
  '        k   k',
  '        g   g',
  '        k   k',
  '        g   g',
  '        g   g',
  '        kgg kgg',
]

const daylight = new Map(Object.entries({r:'#e04a3f',w:'#e4e4da',s:'#adb9c5',k:'#303647',g:'#616d7b',o:'#b37c40'}))
const night = new Map(Object.entries({r:'#e04a3f',w:'#f6f3e8',s:'#bdc4cb',k:'#858fa1',g:'#a1abba',o:'#e9b777'}))
function standingCrane(ctx:CanvasRenderingContext2D,dark:boolean,t:number) {
  const ink = dark ? night : daylight
  ctx.fillStyle = dark?'#88aec8':'#84a7b9'
  for (let i=0;i<3;i++) {
    const phase = (t/3+i/3)%1
    ctx.globalAlpha = 0.6*Math.sin(phase*Math.PI)
    const width = 16+28*phase
    ctx.fillRect(73-width,94+phase*7,width*0.78,1.5)
    ctx.fillRect(78+width*0.22,94+phase*7,width*0.78,1.5)
  }
  ctx.globalAlpha = 1
  crane.forEach((line,y)=>{
    for (let x=0;x<line.length;x++) {
      const color = ink.get(line.charAt(x))
      if (!color) {continue}
      ctx.fillStyle = color
      ctx.fillRect(43+x*3,15+y*3,2.82,2.82)
    }
  })
}

// The artwork has eight wing/tail phases. Rasterize each at most once per
// palette and theme, then move the transparent tile in continuous screen space.
const tiles = new Map<string,HTMLCanvasElement>()
function tile(kind:Animal,index:number,phase:number,dark:boolean) {
  const frame = Math.floor((phase%1)*8)
  const key = [kind,index,frame,dark].join('.')
  const found = tiles.get(key)
  if (found) {return found}
  const image = document.createElement('canvas')
  image.width = image.height = 115
  const ctx = image.getContext('2d')
  if (!ctx) {throw new Error('Animal artwork canvas is unavailable')}
  sprite(ctx,{k:kind,vi:index,x:57.5,y:57.5,vx:1,ph:frame/8,th:0,size:21},5,dark,115,115)
  tiles.set(key,image)
  return image
}

export function drawScene(ctx:CanvasRenderingContext2D,kind:Animal,dark:boolean,t:number,size:LoaderSize='page') {
  const icon = size==='icon'
  const scale = ctx.canvas.height/112
  ctx.setTransform(scale,0,0,scale,icon ? -28*scale : 0,0)
  ctx.clearRect(0,0,168,112)
  if (kind==='crane') {standingCrane(ctx,dark,t); return}
  const flock = kind==='butterfly' || kind==='moth'
  const closeUp = icon && flock
  const inlineFlock = size==='inline' && flock
  for (const p of poses(kind,t)) {
    // At button size use a close-up of one of the insects.
    if (closeUp && p.index!==0) {continue}
    const image = tile(kind,p.index,p.phase,dark)
    // Give small wings more pixels while keeping the tips inside the line.
    const span = closeUp ? 91 : inlineFlock ? p.span*1.22 : p.span
    const y = inlineFlock ? 56+(p.y-56)*0.8 : p.y
    const width = span*image.width/105
    ctx.save()
    ctx.translate(closeUp ? 84 : p.x,closeUp ? 56 : y)
    ctx.rotate(closeUp ? p.angle/2 : p.angle)
    ctx.globalAlpha = icon ? 1 : Math.min(1,0.97+p.depth*0.16)
    ctx.drawImage(image,-width/2,-width/2,width,width)
    ctx.restore()
  }
}

// Share one clock between the visible loaders. Minimized Electron windows
// also signal paper-visibility, even when DevTools keeps document.hidden false.
const active = new Set<(seconds:number)=>void>()
let request = 0
let last = 0
function tick(now:number) {
  request = requestAnimationFrame(tick)
  const ms = now-last
  if (ms<1000/30-1) {return}
  last = now
  for (const advance of active) {advance(Math.min(ms,80)/1000)}
}
function syncClock() {
  if (active.size && !isPageHidden()) {
    if (!request) {
      last = performance.now()
      request = requestAnimationFrame(tick)
    }
  } else {
    cancelAnimationFrame(request)
    request = 0
  }
}

export function mountScene(canvas:HTMLCanvasElement,kind:Animal,dark:boolean,animate:boolean,controller:AbortController,size:LoaderSize) {
  const {signal} = controller
  const ctx = canvas.getContext('2d')
  if (!ctx) {return}
  let time = 0
  const step = (seconds:number) => {
    time += seconds
    try {drawScene(ctx,kind,dark,time,size)}
    catch {controller.abort()}
  }
  const visible = (show:boolean)=>{
    if (show && !signal.aborted) {active.add(step)}
    else {active.delete(step)}
    syncClock()
  }
  signal.addEventListener('abort',()=>{
    visible(false)
    delete canvas.dataset.animal
    ctx.clearRect(0,0,168,112)
  },{once:true})
  canvas.addEventListener('contextlost',()=>controller.abort(),{signal})
  step(0)
  if (signal.aborted) {return}
  canvas.dataset.animal = kind
  if (!animate) {return}
  // Distinct handlers let each signal release its own event subscriptions.
  const onVisibility = ()=>{if (!signal.aborted) {syncClock()}}
  document.addEventListener('visibilitychange',onVisibility,{signal})
  document.addEventListener('paper-visibility',onVisibility,{signal})
  if (typeof IntersectionObserver==='undefined') {visible(true); return}
  const observer = new IntersectionObserver(([entry])=>visible(!!entry?.isIntersecting))
  signal.addEventListener('abort',()=>observer.disconnect(),{once:true})
  observer.observe(canvas)
}

import {BUTTERFLY,BUTTERFLY_CELLS,EYES,HEAD,WATER} from '../../../frontend/src/brand/pondGeometry'
import {APP_ICON_PALETTE} from '../../../frontend/src/brand/appIcon'
import {drawPond,shoreOf} from '../composer/pond'
import {sprite} from '../composer/zoo'
import {keepDrawing} from './animalScene'
import {POINTS,angles,eyeColour,eyeSizes,mainFace,outline,profileOf,rgb,tint} from './face/looks'

/* The icon of SKAZ comes alive while the library opens: the character looks out of the pond of the home screen and a
   butterfly lands on its head. Lengths of the character are counted in its radius, from the middle of its head. */

const CELL = 10
const clamp = (value:number,low=0,high=1)=>Math.min(high,Math.max(low,value))
const mix = (from:number,to:number,part:number)=>from+(to-from)*part
const smooth = (value:number)=>{const p = clamp(value); return p*p*(3-2*p)}

/** How deep the character stands and where its guest sits: both as on the icon. */
const deep = (HEAD.y-WATER.top)/HEAD.r
const seat = {x:(BUTTERFLY.x-HEAD.x)/HEAD.r,y:(BUTTERFLY.bottom-HEAD.y)/HEAD.r}
/** The eyes stand as far apart as on the icon, whatever form the user gave them. */
const eye = {size:EYES[0].r/HEAD.r/eyeSizes.dot[0],gap:(EYES[1].x-EYES[0].x)/2/HEAD.r/eyeSizes.dot[2]}
/** Seconds until the character is up, and until the butterfly sits. */
export const SETTLED = 1.4
export const LANDED = 2.7
const TAKES_OFF = 0.6

export interface Moment {
  /** The middle of the head below the surface. A negative number is above it. */
  head:number
  /** 1: the eyes are open, 0: closed. */
  open:number
  gaze:{x:number,y:number}
  /** `wings`: the visible share of their width. */
  guest:{x:number,y:number,wings:number}
}

export function moment(t:number):Moment {
  const wander = {x:0.08,y:-0.05}
  if (t===Infinity) {return {head:deep,open:1,gaze:wander,guest:{...seat,wings:1}}}
  const back = clamp(t/SETTLED)-1
  const rise = 1+1.7*back**3+0.7*back**2
  const head = mix(1.4,deep,rise)+(t>SETTLED ? 0.02*Math.sin((t-SETTLED)*1.25) : 0)
  const way = smooth((t-TAKES_OFF)/(LANDED-TAKES_OFF)), left = 1-way
  const x = mix(2.7,seat.x,way)+Math.sin(t*3.1)*0.2*left
  const y = mix(-2.1,seat.y,way)-Math.sin(way*Math.PI)*0.3+Math.sin(t*4.3)*0.1*left
  const sits = smooth((t-LANDED+0.35)/0.35)
  const wings = mix(0.3+0.7*Math.abs(Math.cos(t*11)),1-0.18*Math.max(0,Math.sin(t*1.7))**3,sits)
  // The eyes follow the guest until it sits, then look around.
  const far = Math.hypot(x,y) || 1, follows = 1-smooth((t-LANDED-0.3)/0.8)
  const gaze = {
    x:mix(wander.x+0.07*Math.sin(t*0.6),x/far*0.2,follows),
    y:mix(wander.y+0.03*Math.cos(t*0.43),y/far*0.16,follows),
  }
  const blink = t%3.9
  return {head,open:blink<0.16 && t>1 ? Math.abs(1-blink/0.08) : 1,gaze,guest:{x,y,wings}}
}

/** The scene on a sheet of this size. */
export function place(width:number,height:number) {
  return {x:width/2,shore:shoreOf(height,0,CELL),r:clamp(Math.min(height*0.12,width*0.16),48,96)}
}

/** The guest is a butterfly by day and a moth by night. */
export const guestOf = (zoo:ReadonlyArray<string>)=>!zoo.length || zoo.includes('butterfly') || zoo.includes('moth')

export interface PondLook {dark:boolean,moving:boolean,zoo:ReadonlyArray<string>}
type Stage = ReturnType<typeof place> & {width:number,height:number}

function drawCharacter(ctx:CanvasRenderingContext2D,{x,shore,r,width,height}:Stage,{head,open,gaze}:Moment,water:string,dark:boolean) {
  const look = mainFace.get(), profile = profileOf(look.shape), colour = tint(look.color,dark), y = shore+head*r
  const body = new Path2D(outline(angles.map((a,i)=>[x+Math.cos(a)*r*(profile[i] ?? 1),y+Math.sin(a)*r*(profile[i] ?? 1)] as const)))
  const part = (top:number,bottom:number,ink:string,alpha:number)=>{
    ctx.save(); ctx.clip(body)
    ctx.globalAlpha = alpha; ctx.fillStyle = ink; ctx.fillRect(0,top,width,bottom-top)
    ctx.restore()
  }
  part(0,shore,colour,1)
  // The water shows through the part that is under it, and colours it.
  part(shore,height,colour,dark ? 0.2 : 0.38)
  part(shore,height,water,0.3)
  const [rx,ry,gap] = eyeSizes[look.eyes], unit = r*eye.size
  ctx.save(); ctx.beginPath(); ctx.rect(0,0,width,shore); ctx.clip()
  ctx.fillStyle = eyeColour(rgb(colour))
  for (const side of [-1,1]) {
    ctx.beginPath()
    ctx.ellipse(x+(side*gap*eye.gap+gaze.x)*r,y+(gaze.y-0.14)*r,rx*unit,Math.max(1,ry*unit*open),0,0,Math.PI*2)
    ctx.fill()
  }
  ctx.restore()
}

function drawGuest(ctx:CanvasRenderingContext2D,{x,shore,r}:Stage,{head,guest}:Moment,dark:boolean) {
  const ink = APP_ICON_PALETTE[dark ? 'dark' : 'default'].butterfly, unit = r/HEAD.r
  // A character of another shape is taller or lower than the round one on the icon.
  const crown = profileOf(mainFace.get().shape)[POINTS*3/4] ?? 1
  const middle = x+guest.x*r, bottom = shore+(head+guest.y+1-crown)*r
  for (const cell of BUTTERFLY_CELLS) {
    ctx.fillStyle = ink[cell.shade]
    ctx.fillRect(middle+(cell.x-BUTTERFLY.x)*unit*guest.wings,bottom+(cell.y-BUTTERFLY.bottom)*unit,cell.size*unit*guest.wings,cell.size*unit)
  }
}

/** One koi crosses under the character from time to time. */
function drawKoi(ctx:CanvasRenderingContext2D,{x,shore,r,width,height}:Stage,t:number,dark:boolean) {
  const reach = Math.min(width/2+80,r*4.4), lap = reach*2+260, way = (t*46+lap*0.25)%lap-reach
  const alpha = smooth((reach-Math.abs(way))/90)
  if (alpha<=0) {return}
  sprite(ctx,{k:'koi',vi:0,vx:1,vy:0,x:x+way,y:shore+Math.min(r*1.25,(height-shore)*0.62)+Math.sin(t*0.9)*6,ph:t*0.6,th:Math.sin(t*1.1)*0.07,size:14},8,dark,width,height,alpha)
}

const token = (host:HTMLElement,name:string)=>{
  host.style.color = 'var('+name+')'
  const colour = getComputedStyle(host).color
  host.style.color = ''
  return colour
}

export function mountPond(host:HTMLElement,{dark,moving,zoo}:PondLook,signal:AbortSignal) {
  const water = document.createElement('canvas'), life = document.createElement('canvas')
  const under = water.getContext('2d'), over = life.getContext('2d')
  if (signal.aborted || !under || !over) {return}
  water.className = life.className = 'h8-pond'
  life.dataset.scene = 'pond'
  host.replaceChildren(water,life)
  const colours = {water:token(host,'--kb-pond'),reed:token(host,'--kb-reed'),moon:token(host,'--kb-moon')}
  const koi = !zoo.length || zoo.includes('koi'), guest = guestOf(zoo)
  let time = 0, painted = -Infinity
  const draw = ()=>{
    const width = Math.max(1,host.clientWidth), height = Math.max(1,host.clientHeight), sharp = Math.min(2,window.devicePixelRatio || 1)
    const stage = {...place(width,height),width,height}, now = performance.now()
    // The same picture at the same moment as on the home screen, which draws it seven times a second.
    if (now-painted>=140 || water.width!==width || water.height!==height) {
      painted = now
      if (water.width!==width || water.height!==height) {water.width = width; water.height = height}
      drawPond(under,{w:width,h:height,shore:stage.shore,cell:CELL,t:moving ? now/1000 : 0,night:dark,tint:colours,veil:()=>1})
    }
    if (life.width!==width*sharp || life.height!==height*sharp) {life.width = width*sharp; life.height = height*sharp}
    over.setTransform(sharp,0,0,sharp,0,0)
    over.clearRect(0,0,width,height)
    const at = moment(moving ? time : Infinity)
    if (koi) {drawKoi(over,stage,moving ? time : 5,dark)}
    drawCharacter(over,stage,at,colours.water,dark)
    if (guest && (time>TAKES_OFF || !moving)) {drawGuest(over,stage,at,dark)}
    over.globalAlpha = 1
  }
  draw()
  const sized = new ResizeObserver(()=>{painted = -Infinity; draw()})
  sized.observe(host)
  signal.addEventListener('abort',()=>{sized.disconnect(); water.width = life.width = 0; host.replaceChildren()},{once:true})
  if (moving) {keepDrawing(life,seconds=>{time += seconds; draw()},signal)}
}

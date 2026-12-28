import {expect,it} from 'vitest'
import {BUTTERFLY,HEAD,WATER} from '../../../frontend/src/brand/pondGeometry'
import {shoreOf} from '../composer/pond'
import {guestOf,LANDED,moment,place,SETTLED} from './pondScene'

const seconds = (from:number,to:number,step=0.05)=>Array.from({length:Math.round((to-from)/step)+1},(_,i)=>from+i*step)

it('stands on the water of the home screen, so that nothing jumps when it opens',()=>{
  for (const height of [580,640,780,860,1200]) {
    expect(place(1000,height).shore).toBe(shoreOf(height,0,10))
    expect(place(1000,height).shore%10).toBe(0)
  }
  // The home screen moves the water down when the question needs the room.
  expect(shoreOf(780,0,10)).toBe(570)
  expect(shoreOf(780,611,10)).toBe(610)
})

it('puts the character in the middle, whole and above the bottom edge',()=>{
  for (const [width,height] of [[320,400],[720,580],[1000,780],[2200,1300]] as const) {
    const {x,r,shore} = place(width,height)
    expect(x).toBe(width/2)
    expect(r).toBeGreaterThanOrEqual(48)
    expect(r).toBeLessThanOrEqual(96)
    expect(x-r).toBeGreaterThan(0)
    // The butterfly on the head stays in the picture too.
    expect(shore-r*2.4).toBeGreaterThan(0)
    expect(shore+r).toBeLessThan(height+r*0.4)
  }
})

it('comes up from under the water and stops as deep as on the icon',()=>{
  expect(moment(0).head).toBeGreaterThan(1)
  const deep = (HEAD.y-WATER.top)/HEAD.r
  expect(moment(SETTLED).head).toBeCloseTo(deep,1)
  for (const t of seconds(SETTLED,30)) {expect(Math.abs(moment(t).head-deep)).toBeLessThan(0.06)}
  // It never leaps out of the water.
  for (const t of seconds(0,SETTLED)) {expect(moment(t).head).toBeGreaterThan(deep-0.16)}
})

it('the butterfly lands where it sits on the icon, and folds its wings only a little there',()=>{
  const rest = {x:(BUTTERFLY.x-HEAD.x)/HEAD.r,y:(BUTTERFLY.bottom-HEAD.y)/HEAD.r}
  const far = moment(0).guest
  expect(Math.hypot(far.x-rest.x,far.y-rest.y)).toBeGreaterThan(1.5)
  for (const t of seconds(LANDED,LANDED+20)) {
    const {x,y,wings} = moment(t).guest
    expect(x).toBeCloseTo(rest.x,5)
    expect(y).toBeCloseTo(rest.y,5)
    expect(wings).toBeGreaterThan(0.7)
    expect(wings).toBeLessThanOrEqual(1)
  }
  const flight = seconds(0.8,LANDED-0.2,0.02).map(t=>moment(t).guest.wings)
  expect(Math.min(...flight)).toBeLessThan(0.45)
})

it('watches the butterfly come, blinks now and then and keeps its eyes on the face',()=>{
  expect(moment(LANDED-0.8).gaze.x).toBeGreaterThan(0)
  expect(moment(LANDED-0.8).gaze.y).toBeLessThan(0)
  const open = seconds(0,30).map(t=>moment(t).open)
  expect(Math.min(...open)).toBeLessThan(0.3)
  expect(open.filter(value=>value===1).length/open.length).toBeGreaterThan(0.9)
  for (const t of seconds(0,30)) {expect(Math.hypot(moment(t).gaze.x,moment(t).gaze.y)).toBeLessThan(0.3)}
})

it('the still picture is the settled one, with open eyes and a guest on the head',()=>{
  expect(moment(Infinity)).toEqual({head:expect.closeTo((HEAD.y-WATER.top)/HEAD.r,5),open:1,gaze:{x:expect.any(Number),y:expect.any(Number)},
    guest:{x:(BUTTERFLY.x-HEAD.x)/HEAD.r,y:(BUTTERFLY.bottom-HEAD.y)/HEAD.r,wings:1}})
})

it('invites only the animals the user keeps',()=>{
  expect(guestOf(['butterfly','koi'])).toBe(true)
  expect(guestOf(['moth'])).toBe(true)
  expect(guestOf(['koi','crane'])).toBe(false)
  // An empty choice means every animal, as on the home screen.
  expect(guestOf([])).toBe(true)
})

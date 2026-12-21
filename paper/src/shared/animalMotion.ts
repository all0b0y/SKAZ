// Coordinates in a 168 × 112 stage. Positive depth is towards the viewer.
export const animals = ['butterfly','moth','dragonfly','crane','koi'] as const
export type Animal = (typeof animals)[number] | 'jelly'
export type LoaderSize = 'page'|'panel'|'inline'|'icon'
const tau = Math.PI * 2
const {sin,cos} = Math

export function chooseAnimal(enabled:ReadonlyArray<string>, previous:string | undefined, random:number):Animal {
  const selected:Array<Animal> = animals.filter(k=>enabled.includes(k))
  // Keep a custom home-screen selection that includes the jellyfish.
  if (selected.length < animals.length && enabled.includes('jelly')) {selected.push('jelly')}
  const pool = selected.length ? selected : animals
  const next = pool.filter(k=>k!==previous)
  return next[Math.floor(random * next.length)] ?? pool[0] ?? 'butterfly'
}

function pose(x:number,y:number,span:number,angle:number,phase:number,index=0,depth=0) {
  return {x:84+x, y:56+y, span, angle, phase, index, depth}
}

export function poses(kind:Animal,t:number) {
  switch (kind) {
    case 'butterfly':
    case 'moth': {
      // Tilt the whole triangle through the viewer's line of sight. Each insect
      // also drifts in and out of formation, with its own bank and wing cycle.
      const moth = kind==='moth'
      const turn = t * (moth ? 1.58 : 1.26) + 0.18*sin(t*2.1)
      const tilt = 0.88 + 0.91*sin(t*1.11-0.2)
      return [0,1,2].map(i=>{
        const offset = i*tau/3
        const a = turn + offset - Math.PI/2 + 0.16*sin(t*2.4+offset)
        const beat = t * ((moth ? 2.95 : 2.18) + i*0.13) + i*0.36
        const depth = sin(a)*sin(tilt) + 0.14*sin(2.1*t+offset)
        const x = (42+6*sin(1.83*t+offset))*cos(a) + 6*sin(2.3*t+offset)
        const y = 27*sin(a)*cos(tilt) + 6*sin(2.65*t+offset) - 1.25*cos(beat*tau)
        return pose(x,y,(moth ? 36 : 39)*(1+depth*0.31),0.46*sin(a+0.4)+0.18*cos(2.8*t+offset),beat,i,depth)
      }).sort((a,b)=>a.depth-b.depth)
    }
    case 'dragonfly': {
      const glide = Math.tanh(2.3*sin(1.74*t))
      return [pose(14*glide+2*sin(3.4*t),6*sin(2.1*t)+1.3*sin(7.3*t),83, -0.28+0.22*sin(1.74*t+1),6.4*t)]
    }
    case 'crane': return [pose(0,0,92,0,0)]
    case 'koi': {
      const f = t*tau/5
      const a = f+0.09*sin(2*f)
      return [pose(24*cos(a),24*sin(a),64,a+Math.PI/2,1.4*t)]
    }
    case 'jelly': return [pose(6*sin(1.2*t),8*cos(2*t),84,0.09*sin(1.2*t),0.55*t)]
  }
}

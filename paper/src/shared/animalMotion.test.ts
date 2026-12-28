import {expect,it} from 'vitest'
import {poses,chooseAnimal,animals} from './animalMotion'

it('chooses a new scene on each wait while respecting a restricted selection', () => {
  for (const previous of animals) {
    for (const roll of [0,0.3,0.99]) {
      expect(chooseAnimal(animals, previous, roll)).not.toBe(previous)
      expect(chooseAnimal(['koi','crane'],'koi',roll)).toBe('crane')
      expect(chooseAnimal(['dragonfly'],'dragonfly',roll)).toBe('dragonfly')
      expect(chooseAnimal(['koi','jelly'],'koi',roll)).toBe('jelly')
    }
  }
})

it.each(['butterfly','moth'] as const)('keeps a trio of %s changing places in depth', kind => {
  const frames = Array.from({length:180}, (_,i) => poses(kind,i/20))
  const [a,b,c] = frames[0]!
  expect(frames[0]).toHaveLength(3)
  expect(Math.abs((b!.x-a!.x)*(c!.y-a!.y)-(b!.y-a!.y)*(c!.x-a!.x))).toBeGreaterThan(1000)
  expect(new Set(frames.map(frame=>frame.at(-1)?.index)).size).toBe(3)
  for (const i of [0,1,2]) {
    const sizes = frames.map(frame=>frame.find(p=>p.index===i)!.span)
    expect(Math.max(...sizes)).toBeGreaterThan(1.4*Math.min(...sizes))
  }
})

it('swims forward around the full pond, keeps the crane planted and lets the dragonfly hover', () => {
  const fish = poses('koi',0)[0]!
  const next = poses('koi',0.01)[0]!
  expect((next.x-fish.x)*Math.cos(fish.angle)+(next.y-fish.y)*Math.sin(fish.angle)).toBeGreaterThan(0)
  expect(poses('koi',5)[0]?.x).toBeCloseTo(fish.x)
  expect(poses('koi',2.5)[0]?.x).toBeLessThan(fish.x)
  expect(poses('crane',1)).toEqual(poses('crane',5))
  expect(poses('dragonfly',1)).toHaveLength(1)
  expect(poses('dragonfly',1)).not.toEqual(poses('dragonfly',2))
})

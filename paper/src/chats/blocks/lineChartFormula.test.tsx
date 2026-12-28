import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { KbAnswerBlockPart, KbLineChartBlock } from '../../types'
import FormulaBlock from './formula'
import LineChart from './line_chart'
import type { Evidence } from './types'

const part: KbAnswerBlockPart = {
  type:'answer_block', id:'figure', state:'ready', block:null, sources:[],
  hidden:0, error:null, raw:null, beside:false, link:null, markdown:null,
}
const refs = (item:Evidence) => item.agent ? 'Agent' : '[' + item.src?.join(',') + ']'
const line: KbLineChartBlock = {
  kind:'line_chart', title:'Сбережение', unit:'%',
  x:['сразу','20 мин','1 ч','9 ч','1 день','2 дня','6 дней','31 день'],
  series:[{id:'a',label:'Эббингауз, 1885',src:[0],agent:false,values:[100,58.2,44.2,35.8,33.7,27.8,25.4,21.1]}],
}

afterEach(()=>vi.unstubAllGlobals())

it('uses the story scale, keeps the checked series reference, and reveals points on hover and keyboard',()=>{
  const {container}=render(<LineChart part={part} block={line} refs={refs}/>)
  const svg=screen.getByRole('img',{name:'Сбережение'})
  expect(svg.getAttribute('viewBox')).toBe('0 0 680 250')
  expect(svg.querySelector('path')?.getAttribute('d')).toMatch(/^M34\.0 12\.0L/)
  expect(svg.querySelectorAll('line.ax')).toHaveLength(5)
  expect(screen.getByText('Шкала времени неравномерная')).toBeTruthy()
  expect(container.querySelector('.b54-leg')?.textContent).toContain('Эббингауз, 1885 [0]')
  const points=svg.querySelectorAll('.hit')
  fireEvent.mouseEnter(points[1]!)
  expect(svg.querySelector('.tip')?.textContent).toBe('58.2%')
  fireEvent.mouseLeave(points[1]!)
  expect(svg.querySelector('.tip')).toBeNull()
  const slider=screen.getByRole('slider')
  fireEvent.focus(slider)
  fireEvent.keyDown(slider,{key:'ArrowRight'})
  expect(slider.getAttribute('aria-valuetext')).toContain('20 мин')
  fireEvent.keyDown(slider,{key:'End'})
  expect(svg.querySelector('.tip')?.textContent).toBe('21.1%')
  fireEvent.blur(slider)
  expect(svg.querySelector('.tip')).toBeNull()
})

it('compares three lines without colour, with one shared scale and no lost coincident values',()=>{
  const block: KbLineChartBlock = {...line,x:['A','B'],unit:'ms',series:[
    {id:'one',label:'First',src:[0],agent:false,values:[-2,2]},
    {id:'two',label:'Second',src:[1],agent:false,values:[0,2]},
    {id:'three',label:'Third',src:[],agent:true,values:[2,2]},
  ]}
  render(<LineChart block={block} refs={refs} part={part}/>)
  const svg=screen.getByRole('img')
  const paths=Array.from(svg.querySelectorAll('path.l'))
  expect(new Set(paths.map(p=>p.getAttribute('stroke-dasharray'))).size).toBe(3)
  for (const target of svg.querySelectorAll('.hit')) {
    const start=Number(target.getAttribute('x'))
    expect(start).toBeGreaterThanOrEqual(0)
    expect(start+Number(target.getAttribute('width'))).toBeLessThanOrEqual(680)
  }
  const dots=Array.from(svg.querySelectorAll('.p'))
  expect(dots.slice(0,3).map(p=>p.getAttribute('cy'))).toEqual(['222','117','12'])
  fireEvent.mouseEnter(svg.querySelectorAll('.hit')[1]!)
  expect(svg.querySelectorAll('.tip text')).toHaveLength(3)
  const tip=svg.querySelector('.tip')?.textContent
  for (const label of ['First','Second','Third']) {expect(tip).toContain(label)}
  expect(screen.queryByText('Шкала времени неравномерная')).toBeNull()
})

it.each([[0,0],[-Number.MAX_VALUE,Number.MAX_VALUE],[0,Number.MIN_VALUE]])('keeps finite axes for %s and %s',(a,b)=>{
  const block={...line,unit:null,x:['A','B'],series:line.series.map(s=>({...s,values:[a,b]}))}
  render(<LineChart block={block} refs={refs} part={part}/>)
  expect(screen.getByRole('img').outerHTML).not.toMatch(/NaN|Infinity/)
})

it('uses Paper math for the expression and each symbol, preserving individual source ownership',async()=>{
  vi.stubGlobal('IntersectionObserver',class {
    constructor(private readonly callback:(entries:Array<{isIntersecting:boolean}>)=>void) {}
    observe() {this.callback([{isIntersecting:true}])}
    disconnect() {}
  })
  const {container}=render(<FormulaBlock block={{kind:'formula',title:null,tex:String.raw`I_n = I_{n-1} \cdot EF`,symbols:[
    {id:'1',symbol:'I_n',text:'новый интервал',src:[],agent:true},
    {id:'2',symbol:'EF',text:'фактор лёгкости',src:[1],agent:false},
  ]}} part={part} refs={refs}/>)
  expect(container.querySelector('.b54-fm .eq .paper-math')).toBeTruthy()
  expect(container.querySelectorAll('dt .paper-math')).toHaveLength(2)
  expect(Array.from(container.querySelectorAll('dd'),node=>node.textContent)).toEqual([
    'новый интервал Agent','фактор лёгкости [1]',
  ])
  await waitFor(()=>expect(container.querySelectorAll('.katex')).toHaveLength(3))
})

it('prints the one source shared by every symbol only after the final definition',()=>{
  vi.stubGlobal('IntersectionObserver',class {observe() {} disconnect() {}})
  const {container}=render(<FormulaBlock block={{kind:'formula',title:null,tex:'a=b',symbols:[
    {id:'a',symbol:'a',text:'first',src:[1],agent:false},
    {id:'b',symbol:'b',text:'second',src:[1],agent:false},
  ]}} part={part} refs={refs}/>)
  expect(Array.from(container.querySelectorAll('dd'),node=>node.textContent?.trim())).toEqual(['first','second [1]'])
})

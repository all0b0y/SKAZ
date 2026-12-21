import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import Rich from '../../shared/rich'
import type { KbCanvasBlock, KbCanvasSceneCircle } from '../../types'
import { LiveCanvas, ReadyCanvas } from '.'
import { check } from './schema'
import { splitCanvas } from './messages'
import cases from './contracts.json'

vi.mock('../../shared/markdown', async load => ({ ...await load<{prepareMarkdown: () => void}>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode>; inline?: boolean }) => <Rich {...props} inline={props.inline ?? false} /> }))

function block(rows: KbCanvasBlock['components'], data_model: KbCanvasBlock['data_model'] = {}): KbCanvasBlock {
  return {kind:'canvas',title:null,data_model,components:[{id:'root',component:'Column',children:rows.map(r=>r.id)},...rows]}
}
function draw(rows: KbCanvasBlock['components'], data?: KbCanvasBlock['data_model']) {
  return render(<ReadyCanvas block={block(rows,data)}/>).container
}
const slider = {id:'sl',component:'Slider',label:'Gain',min:1,max:10,value:{'@path':'/k'}} satisfies KbCanvasBlock['components'][number]
const stat = {id:'st',component:'Stat',label:'Gain value',value:{'@call':'format',args:{template:'{k}x'}}} satisfies KbCanvasBlock['components'][number]
const choice = {id:'ch',component:'Choice',label:'Mode',options:[{label:'Cold',value:'c'},{label:'Hot',value:'h'}],value:{'@path':'/mode'}} satisfies KbCanvasBlock['components'][number]
const circle:KbCanvasSceneCircle = {shape:'circle',cx:30,cy:20,r:15,onSelect:{path:'/selected',value:'Alpha'}}
const formula = {id:'g',component:'Chart',xRange:[0,0.00002],series:[{name:'Rate',expr:'x'}]} satisfies KbCanvasBlock['components'][number]

it.each(cases)('accepts the same document as the Python checker ($label)',item => {
  expect(!!check(item.component)).toBe(item.valid)
})
it.each([2600,3999,4000,4001])('counts Unicode code points for Text (%i)',length => {
  const text='😀'.repeat(length-2)+'a\u0301'
  const c=draw([{id:'txt',component:'Text',text}])
  if(length<=4000){expect(c.textContent).toContain(text)}
  else{expect(c.textContent).toMatch(/4000/)}
})
it('keeps a fenced example as code and extracts the real canvas after it',()=>{
  const raw='```skaz-canvas\n{}\n```'
  const example='````markdown\n'+raw+'\n````'
  for(let i=1;i<=example.length;i++) {expect(splitCanvas(example.slice(0,i)).some(p=>p.kind==='canvas')).toBe(false)}
  expect(splitCanvas(example+'\n'+raw)).toEqual([{kind:'text',text:example},{kind:'canvas',body:'{}',closed:true}])
})
it('keeps links local to the canvas',()=>{
  const link='[Reference](https://example.org/)'
  const c=draw([{id:'intro',component:'Text',text:link},{id:'tbl',component:'Table',columns:['A'],rows:[[link]]}])
  expect(c.textContent).toContain('Reference')
  expect(c.querySelector('a')).toBeNull()
})
it('keeps labels and hints local when the pointer or keyboard inspects a chart',async()=>{
  const c=draw([{id:'graph',component:'Chart',variant:'line',labels:['[Local](https://example.org/a(b))','B'],
    series:[{name:'[Curve](https://example.org/)',values:[15,33]}],yRange:[0,10]}])
  const graph=c.querySelector('.cv-ln')!
  const first=graph.querySelector('.hit')!
  await act(async()=>{fireEvent.mouseEnter(first)})
  expect(graph.querySelector('.cv-tip')?.textContent).toContain('Local')
  expect(graph.getAttribute('aria-label')).toBe('Curve')
  expect(c.textContent).not.toContain('https:')
  expect(c.querySelector('a')).toBeNull()
  await act(async()=>{fireEvent.keyDown(graph,{key:'Home'})})
  expect(graph.getAttribute('aria-valuetext')).toBe('Local, 15')
  expect(c.querySelector('.cv-chart')?.getAttribute('data-snapshot')).not.toContain('https:')
})
it('bounds both edge hit areas even when two points exceed the fixed scale',()=>{
  const c=draw([{id:'graph',component:'Chart',variant:'line',labels:['A','B'],
    series:[{name:'Curve',values:[15,33]}],yRange:[0,10]}])
  const svg=c.querySelector('.cv-ln svg')!
  const width=Number(svg.getAttribute('viewBox')?.split(' ')[2])
  const hits=svg.querySelectorAll('.hit')
  expect(hits).toHaveLength(2)
  for(const area of hits){
    const x=Number(area.getAttribute('x'))
    expect(x).toBeGreaterThanOrEqual(0)
    expect(x+Number(area.getAttribute('width'))).toBeLessThanOrEqual(width)
  }
})
it('shows complete endpoint markers on the edges of the plotting area',()=>{
  const c=draw([{id:'g',component:'Chart',variant:'line',labels:['First','Last'],
    series:[{name:'Limits',values:[0,10]}],yRange:[0,10]}])
  const clip=c.querySelector('clipPath rect')!
  const x=Number(clip.getAttribute('x')),y=Number(clip.getAttribute('y'))
  const markers=c.querySelectorAll('.cv-ln circle.p')
  expect(markers).toHaveLength(2)
  for(const marker of markers){
    const cx=Number(marker.getAttribute('cx')),cy=Number(marker.getAttribute('cy'))
    const radius=Number(marker.getAttribute('r'))
    expect(cx-radius).toBeGreaterThanOrEqual(x)
    expect(cx+radius).toBeLessThanOrEqual(x+Number(clip.getAttribute('width')))
    expect(cy-radius).toBeGreaterThanOrEqual(y)
    expect(cy+radius).toBeLessThanOrEqual(y+Number(clip.getAttribute('height')))
  }
})
it('distinguishes two small measurements and small tick labels from zero',()=>{
  const c=draw([formula,{id:'tbl',component:'Table',columns:['A'],rows:[[0.000021],[-0.000032],[0]]},{...stat,value:'0.000021'}])
  expect(c.querySelector('.cv-stat strong')?.textContent).not.toBe('0')
  expect(new Set([...c.querySelectorAll('td')].map(td=>td.textContent)).size).toBe(3)
  for(const selector of ['.cv-ln svg > text','.cv-ln svg g text']){
    const labels=[...c.querySelectorAll(selector)].map(t=>t.textContent)
    expect(labels.length).toBeGreaterThan(2)
    expect(new Set(labels).size).toBe(labels.length)
  }
})
it('preserves small and signed slider steps',()=>{
  const c=draw([{...slider,min:0,max:0.01}],{k:0.005})
  const control=c.querySelector('input')!
  expect(control.value).toBe('0.005')
  expect(Number(control.step)).toBeLessThan(0.005)
})
it('reports out-of-bounds input and aligns the view with calculations',()=>{
  const c=draw([slider,stat,choice],{k:90,mode:'xx'})
  expect(c.querySelector('output')?.textContent+'x').toBe(c.querySelector('.cv-stat strong')?.textContent)
  expect(c.textContent).toMatch(/90/)
  expect(c.textContent).toMatch(/xx/)
  expect(c.querySelectorAll('[aria-checked=true]').length).toBeLessThanOrEqual(1)
})
it('uses arrows and a single tab entry for choice controls',async()=>{
  draw([choice],{mode:'c'})
  const first=screen.getByRole('radio',{name:'Cold'}), second=screen.getByRole('radio',{name:'Hot'})
  expect(second.tabIndex).toBe(-1)
  first.focus()
  await act(async()=>{fireEvent.keyDown(first,{key:'ArrowRight'})})
  expect(document.activeElement).toBe(second)
  expect(second.getAttribute('aria-checked')).toBe('true')
})
it('gives scene controls a name and counts dropped shapes',()=>{
  const c=draw([{id:'s',component:'Scene',elements:[circle,{shape:'polygon',points:[[1]]}]}])
  expect(screen.getByRole('button',{name:'Alpha'})).toBe(c.querySelector('.cv-scene-hit'))
  expect(c.textContent).toMatch(/s.elements\[1\]/)
})
it.each(['Enter',' '])('activates a named shape with %s',async key=>{
  draw([{id:'s',component:'Scene',elements:[circle]}])
  const shape=screen.getByRole('button',{name:'Alpha'})
  await act(async()=>{fireEvent.keyDown(shape,{key})})
  expect(screen.getByRole('button',{name:'Alpha'}).getAttribute('aria-pressed')).toBe('true')
})
it('keeps one of six series visible, gaps disconnected, and keyboard inspection available',()=>{
  const series=Array.from({length:6},(_,i)=>({name:'Line '+i,values:[10+i,null,20+i]}))
  const c=draw([{id:'g',component:'Chart',variant:'line',labels:['a','b','c'],series}])
  const buttons=screen.getAllByRole('button')
  expect(buttons).toHaveLength(6)
  buttons.forEach(button=>fireEvent.click(button))
  expect(c.querySelectorAll('button[aria-pressed=true]')).toHaveLength(1)
  expect(c.querySelector('.cv-ln path.l')?.getAttribute('d')).toMatch(/^M[^L]+M[^L]+$/u)
  const graph=screen.getByRole('slider')
  fireEvent.keyDown(graph,{key:'End'})
  expect(graph.getAttribute('aria-valuenow')).toBe('3')
  fireEvent.keyDown(graph,{key:'ArrowLeft'})
  expect(graph.getAttribute('aria-valuetext')).toContain('—')
  fireEvent.keyDown(graph,{key:'Home'})
  expect(graph.getAttribute('aria-valuenow')).toBe('1')
})
it('aligns signed slider values with the specified step and initial data',()=>{
  const c=draw([{...slider,min:-0.1,max:0.1,step:0.01},stat],{k:-0.044})
  const sliderInput=c.querySelector('input')!
  expect(sliderInput.step).toBe('0.01')
  expect(sliderInput.value).toBe('-0.04')
  expect(c.querySelector('.cv-stat strong')?.textContent).toBe('-0.04x')
  expect(c.textContent).toContain('-0.044')
})
it('supports expanding a graph with clipped values',()=>{
  const c=draw([{id:'g',component:'Chart',variant:'line',labels:['a','b'],series:[{name:'F',values:[15,33]}],yRange:[0,10]}])
  fireEvent.click(screen.getByRole('button',{name:/full range/i}))
  expect(c.querySelector('path.l')?.getAttribute('d')).not.toMatch(/ -[0-9]/)
})
it('does not transfer a model update to another independent surface',()=>{
  const doc=block([slider,stat],{k:2})
  const body=JSON.stringify([{updateDataModel:{path:'/',value:{k:2}}},{updateComponents:{components:doc.components}},{updateDataModel:{path:'/k',value:5}}])
  const live=render(<LiveCanvas body={body} closed/>)
  expect(live.container.querySelector('.cv-stat strong')?.textContent).toBe('5x')
  live.unmount()
  expect(draw([slider,stat],{k:3}).querySelector('.cv-stat strong')?.textContent).toBe('3x')
})

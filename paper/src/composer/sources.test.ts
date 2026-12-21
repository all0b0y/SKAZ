import {expect,it,vi} from 'vitest'
import {blank} from './drafts'
import {refItem} from './references'
import {buildInput, previewProblem} from './Sources'

vi.mock('../core',()=>({}))

it.each([32,33,49,50,51])('CH-33 keeps %d references and attachments intact, rejecting only values above 50', count => {
  const rows = Array.from({length:count},(_,i)=>refItem('material','m'+i,'Title'+i))
  const files = rows.map((row,i)=>({...row,id:'f'+i,attachment:true}))
  for (const refs of [rows,files,[...rows,...files]]) {
    const next=buildInput({...blank,refs})
    expect(Boolean(next.limit)).toBe(count>50)
    expect(next.input.mentions.length+next.input.attachments.length).toBe(refs.length)
  }
})

it('CH-30 keeps the selected order and flags any omitted documents', () => {
  const refs = Array.from({length:20},(_,i)=>refItem('material','m'+i,'Title'+i))
  const next = buildInput({...blank,refs})
  expect(next.input.mentions.map(row=>row.id)).toEqual(refs.map(r=>r.id))
  const sources = next.input.mentions.map((_,index)=>({kind:'mention' as const,index,
    state:index===12 ? 'partial' as const : index>12 ? 'omitted' as const : 'included' as const}))
  expect(previewProblem(next.input,{kind:'sources',sources,requires_visual:false,can_text_only:false})).toContain('Remove')
})
it('CH-34 refuses both missing preview rows and a known textless image', () => {
  const {input} = buildInput({...blank,refs:[{...refItem('material','file','PNG'),attachment:true}]})
  const base = {kind:'sources' as const,requires_visual:true,can_text_only:false}
  expect(previewProblem(input,{...base,sources:[]})).toContain('checked')
  expect(previewProblem({...input,text_only:true},{...base,sources:[{kind:'attachment',index:0,state:'included'}]})).toContain('no usable text')
})

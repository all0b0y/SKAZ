import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { needsAnswer, Requests } from './decisions'
import type { Decisions } from './decisions'
import { capability } from './model'

vi.mock('./model', () => ({ capability: vi.fn() }))
vi.mock('../core', async () => {
  const { default: Rich } = await import('../shared/rich')
  return { Icon: () => null, invalidate: vi.fn(), mark: vi.fn(), report: vi.fn(), Markdown: ({text}: {text:string}) => <Rich text={text} inline={false}/> }
})
Object.assign(globalThis, { ResizeObserver: class { observe() { /* no layout here */ } disconnect() { /* no layout here */ } } })
afterEach(() => vi.resetAllMocks())

function open(count: number, late = false) {
  const send = vi.fn().mockResolvedValue(undefined)
  const onDecision = vi.fn()
  const options = Array.from({length:count}, (_, i) => ({value:String(i), label:'Choice ' + i}))
  const source = {id:'one', prompt:'Which choice?', required:true, multiSelect:false,
    allowFreeText:true, options, futureField:'extra'}
  const decisions: Decisions = count > 4 ? {
    product: [], resolved: [],
    native: [{id:'one',kind:'question',messageId:null,itemId:null,questions:[source]}],
  } : {
    native: [], resolved: [],
    product: [{id:'one', kind:'question', status:'pending', questions:[source], title:source.prompt,
      detail:null, decisions:[], undoable:false, effect:null, late, answer:null}],
  }
  expect(needsAnswer(decisions)).toBe(!late)
  render(<Requests chatId="chat" decisions={decisions} agent="Codex" onDecision={onDecision} sendMessage={send}/>)
  return {send, onDecision}
}

it.each([2,4,6])('a waiting question renders q53 with %i choices and a future field', async count => {
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  open(count)
  expect(screen.getByText('Codex is waiting for your answer').closest('.q53')).toBeTruthy()
  const choices = screen.getAllByRole('button', {name:/Choice/})
  expect(choices).toHaveLength(count)
  fireEvent.click(choices.at(-1)!)
  await waitFor(() => expect(capability).toHaveBeenCalledWith(count > 4 ? {
    op:'interactions.answer', chatId:'chat', interactionId:'one', answers:[{questionId:'one',selected:['5']}],
  } : {
    op:'product.answer', chatId:'chat', interactionId:'one', optionIndex:count-1,
  }))
  await waitFor(() => expect(screen.queryByText('Which choice?')).toBeNull())
})

it('keeps an expired question actionable and sends one ordinary follow-up', async () => {
  const text = 'Answer to the question: Different'
  vi.mocked(capability).mockResolvedValue({kind:'message',text})
  const {send, onDecision} = open(2,true)
  expect(screen.queryByText(/is waiting/)).toBeNull()
  const input = screen.getByRole('textbox', {name:'Other answer'})
  fireEvent.change(input,{target:{value:' Different '}})
  fireEvent.submit(input.closest('form')!)
  await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(text))
  expect(capability).toHaveBeenCalledWith({op:'product.answer',chatId:'chat',interactionId:'one',text:'Different'})
  expect(onDecision).not.toHaveBeenCalled()
})

it('shows the original prompt with a free text field when no choices survive normalization', async () => {
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  open(0)
  const field=screen.getByRole('textbox',{name:'Other answer'})
  expect(screen.getByText('Which choice?')).toBeTruthy()
  fireEvent.change(field,{target:{value:'My answer'}})
  fireEvent.submit(field.closest('form')!)
  await waitFor(() => expect(capability).toHaveBeenCalledWith({
    op:'product.answer',chatId:'chat',interactionId:'one',text:'My answer',
  }))
})

type Product = Decisions['product'][number]
function wikiCard(wiki: NonNullable<Product['wiki']>, decisions: Product['decisions'] = ['allow','allow_chat','deny']) {
  const item: Product = {id:'page', kind:'wiki_edit', status:'pending', title:'Цикл Карно', detail:'Added\nAfter\n**Raw**',
    decisions, undoable:false, effect:null, wiki}
  render(<Requests chatId="chat" decisions={{native:[],resolved:[],product:[item]}} agent="Codex" onDecision={() => undefined}/>)
  return screen.getByRole('group').textContent
}

it('says what a wiki change does: the new title, the links, the text, and its own verb', () => {
  const none = {newTitle:null, linkingPages:0, changes:[], more:0}
  const renamed = wikiCard({...none, action:'rename', newTitle:'Цикл Карно и предел КПД', linkingPages:3})
  expect(renamed).toContain('Rename the page “Цикл Карно”?')
  expect(renamed).toContain('Цикл Карно и предел КПД')
  expect(renamed).toContain('3 pages link here. Links will use the new title.')
  expect(screen.getByRole('button', {name:/^Rename/}).dataset.decision).toBe('once')
  cleanup()
  const removed = wikiCard({...none, action:'delete', linkingPages:1, changes:[{op:'remove', before:'Предел КПД.', after:null}]}, ['allow','deny'])
  expect(removed).toContain('Delete the page “Цикл Карно”?')
  expect(removed).toContain('1 page links here. Those links will become plain text. You can undo this.')
  expect(screen.getAllByRole('button').map(b => b.dataset.decision)).toEqual(['deny','once'])
  cleanup()
  const added = wikiCard({...none, action:'create', changes:[{op:'add', before:null, after:'Предел **КПД**.'}]})
  expect(added).toContain('Предел КПД.')
  expect(added).not.toMatch(/Added|After|\*/)
})

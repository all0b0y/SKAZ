import { useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { Icon, Popover } from '../core'
import { AnimalLoader } from '../shared/AnimalLoader'
import { captureRows, pillTo } from './reference.js';
import type { Flight } from './reference.js';
import { useSuggestions } from './references';
import type { Item } from './references';

interface Props { anchor: HTMLElement, close: () => void, refs: Array<Item>, choose: (items: Array<Item>, sources:Array<Flight>) => void }
function hover(e: MouseEvent<HTMLElement>) {
  const box = e.currentTarget.getBoundingClientRect()
  e.currentTarget.style.setProperty('--mx', e.clientX - box.left + 'px')
  e.currentTarget.style.setProperty('--my', e.clientY - box.top + 'px')
}

export function Attach({ anchor, close, refs, choose }: Props) {
  const [tab, select] = useState<'lib' | 'new'>('lib')
  const [picked, set] = useState<Array<Item>>([])
  const [query, search] = useState('')
  const [count, limit] = useState(10)
  const { items, loading, error } = useSuggestions(tab === 'lib' ? query : null, count)
  const list = items.filter(x => x.type !== 'chat' && x.type !== 'folder')
  const [over, drop] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    if (pop.current) {pillTo(pop.current,mounted.current)}
    mounted.current = true
    if (tab === 'lib') {input.current?.focus({preventScroll:true})}
  }, [tab])
  const attached = (item: Item) => refs.some(r => r.type === item.type && r.id === item.id)
  const pick = (item: Item) => {
    if (attached(item)) {return}
    set(rows => rows.some(r => r.type === item.type && r.id === item.id)
      ? rows.filter(r => r.type !== item.type || r.id !== item.id) : [...rows,item])
  }
  const take = (files: Array<File>) => {
    if (!files.length) {return}
    const draftKey = anchor.closest<HTMLElement>('.cmp[data-draft-key]')?.dataset.draftKey
    close()
    window.dispatchEvent(new CustomEvent('paper:attach-files', { detail:{ files, draftKey } }))
  }
  return <Popover anchor={anchor} side="top" className="a9w" label="Add to the message" onClose={close}>
    <div ref={pop} className="a9" data-tab={tab}>
      <div className="a9__seg" role="tablist" aria-label="Add to the message">
        <span className="a9__pill" aria-hidden="true"/>
        <button type="button" role="tab" data-act="a9-tab" data-v="lib" aria-selected={tab === 'lib'} onClick={() => select('lib')}>From library</button>
        <button type="button" role="tab" data-act="a9-tab" data-v="new" aria-selected={tab === 'new'} onClick={() => select('new')}>Files</button>
      </div>
      <section className="a9__pane" data-pane="lib" hidden={tab !== 'lib'}>
        <label className="a9__q"><Icon name="search"/><input ref={input} data-role="a9-q" placeholder="Find in your library"
          aria-label="Find in your library" autoComplete="off" spellCheck={false} autoFocus value={query} maxLength={200}
          onChange={e => {search(e.target.value); limit(10)}}
          onKeyDown={e => {
            if (e.key === 'ArrowDown') {e.currentTarget.closest('section')?.querySelector<HTMLElement>('.a9__it')?.focus()}
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && list[0]) {pick(list[0])}
          }}/></label>
        <ul className="a9__list" role="listbox" aria-multiselectable="true" aria-label="Materials, wiki pages and decks" data-role="a9-list"
          onScroll={e => {
            const node=e.currentTarget
            if (node.scrollTop+node.clientHeight >= node.scrollHeight - 60 && count < 50 && list.length >= count) {limit(count + 10)}
          }}>
          {list.map(item => <li className="a9__it" role="option" key={item.type+':'+item.id} aria-disabled={attached(item)}
            aria-selected={attached(item) || picked.some(x => x.type === item.type && x.id === item.id)}
            data-act="a9-pick" data-id={item.id} onClick={() => pick(item)} tabIndex={0} onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(item) }
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault()
                const siblings = e.currentTarget.parentElement?.querySelectorAll<HTMLLIElement>('.a9__it')
                if (!siblings) {return}
                const position = Array.from(siblings).indexOf(e.currentTarget)
                const other = e.key === 'ArrowUp' ? siblings[position-1] ?? input.current : siblings[position+1]
                other?.focus()
              }
            }}>
            <span className="a9__ck" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M3.6 8.4l2.9 2.9 5.9-6.6"/></svg></span>
            <Icon name={item.icon}/><span className="t">{item.title}<small>{item.type === 'material' && item.word !== item.sub ? item.word + ' · ' : ''}{item.sub}</small></span></li>)}
          {!list.length && <li className="a9__none">{error?.message ?? (loading
            ? <span role="status"><AnimalLoader size="inline"/> Searching…</span> : 'Nothing matches «' + query + '»')}</li>}
        </ul>
        <div className="a9__foot"><span data-role="a9-n">{picked.length ? picked.length + ' selected' : 'Choose one or several'}</span>
          <button type="button" className="btn fill sm" data-act="a9-ref" disabled={!picked.length}
            onClick={() => {
              const selected = pop.current ? captureRows(pop.current) : []
              choose(picked.filter(item => !attached(item)),selected.filter(row => !refs.some(r => r.id === row.id)))
            }}>Reference{picked.length > 1 ? ' ' + picked.length : ''}</button></div>
      </section>
      <section className="a9__pane" data-pane="new" hidden={tab !== 'new'}>
        <label className="a9-drop" data-role="a9-drop" data-over={over} onPointerMove={hover}
          onDragOver={e => { e.preventDefault(); e.stopPropagation(); hover(e); drop(true) }}
          onDragEnter={e => {e.preventDefault();e.stopPropagation();drop(true)}} onDragLeave={() => drop(false)}
          onDrop={e => {e.preventDefault();e.stopPropagation();drop(false);take(Array.from(e.dataTransfer.files))}}>
          <input type="file" multiple data-role="a9-file" aria-label="Choose files"
            onChange={e => take(Array.from(e.target.files ?? []))}/>
          <span className="a9-drop__grid" aria-hidden="true"/><span className="a9-drop__card" aria-hidden="true"><i/><i/><i/></span>
          <b>Drop files here, or choose them</b>
          <small>Photos, PDF, Word, slides, tables, code</small>
        </label>
        <div className="a9__foot"><span>Only for this chat. Audio and video are added to Materials.</span></div>
      </section>
    </div>
  </Popover>
}

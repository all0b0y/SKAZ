import { componentsOf, dataUpdatesOf, readStreamingPreview, readValues } from './messages'
import type { DataUpdate } from './messages'
import { CATALOG_ID, Draft, safePointer } from './schema'
import type { Component, SceneElement } from './schema'
import type { Session } from './state'
import type { KbCanvasBlock, KbJsonValue } from '../../types'

type Data = NonNullable<KbCanvasBlock['data_model']>
export type Document = { components: Array<Component>; data: Data; issues: Array<string> }
const object = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v)

/** Bound the untrusted preview before handing a data model to the reactive renderer.
 * The final answer is checked independently by answer_blocks/canvas.py. */
function validData(value:unknown, depth=0, leaves={count:0}): value is KbJsonValue {
  if (depth>4) {return false}
  if (Array.isArray(value)) {return value.length<=64 && value.every(v=>validData(v,depth+1,leaves))}
  if (object(value)) {
    return Object.entries(value).every(([key,v])=>key && Array.from(key).length<=64
      && !['__proto__','prototype','constructor','..'].includes(key) && validData(v,depth+1,leaves))
  }
  leaves.count++
  return leaves.count<=64 && (value===null || typeof value==='boolean' || Number.isFinite(value)
    || (typeof value==='string' && Array.from(value).length<=500))
}

function validMessage(message: unknown) {
  if (!object(message) || (message.version !== undefined && message.version !== '1.0' && message.version !== 'v1.0')) {return false}
  const keys = Object.keys(message).filter(k => k !== 'version')
  const kind = keys[0]
  if (keys.length !== 1 || !kind) {return false}
  const body = message[kind]
  if (!object(body)) {return false}
  switch (kind) {
    case 'createSurface':
      return (body.catalogId === undefined || body.catalogId === CATALOG_ID)
        && (body.dataModel === null || body.dataModel === undefined || object(body.dataModel))
    case 'updateComponents':
      return Array.isArray(body.components) && body.components.every(c => object(c) && typeof c.id === 'string')
    case 'updateDataModel': {
      const path = body.path === undefined ? '/' : body.path
      return typeof path === 'string' && safePointer(path) && 'value' in body && (path !== '/' || object(body.value))
    }
    default: return false
  }
}

// Match json.dumps(ensure_ascii=False), including spaces after commas and colons.
function cleanData(raw: Data): Data | undefined {
  let spaces = 0
  function clean(value: KbJsonValue, depth: number): KbJsonValue {
    if (depth > 4) {return value}
    if (typeof value === 'string') {return value.replaceAll(/⟦[^⟦⟧]*⟧/gu,'').normalize('NFC').replaceAll(/[⟦⟧]/gu,'')}
    if (Array.isArray(value)) {
      spaces += Math.max(0, value.length - 1)
      return value.map(x => clean(x, depth + 1))
    }
    if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value)
      spaces += Math.max(0, entries.length * 2 - 1)
      return Object.fromEntries(entries.map(([key, x]) => [key, clean(x, depth + 1)]))
    }
    return value
  }
  const data: unknown = clean(raw, 0)
  return object(data) && validData(data) && Array.from(JSON.stringify(data)).length + spaces <= 8192 ? data : undefined
}

function set(data: Data, path: string, value: KbJsonValue) {
  if (!safePointer(path) || path === '/') {return}
  const fields = path.slice(1).split('/')
  let parent = data
  for (const key of fields.slice(0,-1)) {
    const child = Object.hasOwn(parent,key) ? parent[key] : undefined
    const copy = object(child) ? {...child} : {}
    parent[key] = copy
    parent = copy
  }
  const last=fields.at(-1)
  if(last) {parent[last] = value}
}

function get(data: Data,path: string) {
  let value: unknown = data
  for (const key of path.slice(1).split('/')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value,key)) {return undefined}
    value = object(value) ? value[key] : Array.isArray(value) ? value[Number(key)] : undefined
  }
  return value
}

/** Parse only committed JSONL suffixes. A transient partial array must never mutate the committed draft. */
export class CanvasReader {
  private draft = new Draft()
  private consumed = ''
  private finalized = false
  private data: Data = {}
  private skipped = 0
  private invalid = false
  private apply({path,value}: DataUpdate) {
    if (path === '/' && object(value)) {this.data = {...value}}
    else {set(this.data, path, value)}
  }
  read(body: string, closed: boolean): Document {
    // Closing a fence can commit a repair at EOF. If that boundary moves,
    // parse the new source instead of appending to the previously repaired JSON.
    if (this.finalized ? !closed || body !== this.consumed : !body.startsWith(this.consumed)) {
      this.draft = new Draft()
      this.consumed = ''
      this.data = {}
      this.skipped = 0
      this.invalid = false
    }
    this.finalized = closed
    const {values,next,skipped,prose} = readValues(body,this.consumed.length,closed)
    this.skipped += skipped
    this.consumed = body.slice(0,next)
    this.invalid ||= prose || !values.every(validMessage)
    const rejected = {components:[], data:{}, issues:['Invalid data']}
    if (this.invalid || (closed && body.slice(next).trim())) {return rejected}
    this.draft.add(componentsOf(values))
    for (const update of dataUpdatesOf(values)) {this.apply(update)}
    const preview = next < body.length ? readStreamingPreview(body,next) : []
    const draft = preview.length ? this.draft.clone() : this.draft
    if (preview.length) {draft.add(preview)}
    const data = cleanData(this.data)
    if (!data) {return rejected}
    const components = draft.tree(data)
    const issues = draft.issues.slice()
    // Preserve recovered records for diagnostics. Invalid JSON never reaches the surface.
    if (this.skipped) {issues.push('Invalid data')}
    return {components, data, issues}
  }
}

function signature(c: Component) {
  if (c.component === 'Slider') {return [c.min,c.max,c.step ?? null,c.unit ?? null]}
  if (c.component === 'Choice') {return c.options.map(opt => opt.value)}
  return null
}

type Hit = {path:string;value:string|number|boolean}
function hits(elements:Array<SceneElement>):Array<Hit> {
  return elements.flatMap(item=>item.shape==='group' ? hits(item.elements)
    : 'onSelect' in item && item.onSelect ? [item.onSelect] : [])
}

type Binding = {path:string; signature:string; base:unknown; save:(value:unknown)=>Array<number>}
const storageKey = (id:string,signature:string) => JSON.stringify([id,signature])

export function prepareView(doc: Document, session: Session) {
  const data = {...doc.data}
  const invalid: Array<{id:string; before:string; after:string}> = []
  const entries = new Map<string, Binding>()
  for (const c of doc.components) {
    if (!(c.component === 'Slider' || c.component === 'Choice' || c.component === 'Toggle')) {continue}
    const target: unknown = c.value
    if(!object(target) || typeof target['@path']!=='string') {continue}
    const path = target['@path']
    const value = get(data,path)
    let base = value
    if (c.component === 'Slider') {
      const raw = typeof value === 'number' && Number.isFinite(value) ? value : c.min
      let valueInRange=Math.min(Math.max(raw,c.min),c.max)
      if(c.step) {
        const offset=(valueInRange-c.min)/c.step
        const steps=Math.min(Math.round(offset),Math.floor((c.max-c.min)/c.step+1e-10))
        if(Number.isFinite(steps) && Math.abs(offset-steps)>1e-10) {
          valueInRange=Number((c.min+steps*c.step).toPrecision(15))
        }
      }
      base=valueInRange
    } else if (c.component === 'Choice') {
      if (value === undefined || value === null) {base = c.options[0]?.value}
    } else if (typeof value !== 'boolean') {base = false}
    if (!Object.is(base,value)) {
      invalid.push({id:c.id, before:value === null || value === undefined ? '—' : String(value).slice(0,80), after:String(base)})
      if (validData(base)) {set(data,path,base)}
    }
    const key = JSON.stringify([c.component,path,signature(c)])
    const save = (v:unknown) => [c.component==='Choice' ? c.options.findIndex(opt=>opt.value===v) : Number(v)]
    entries.set(c.id,{path,signature:key,base,save})
    if (!session.edits.has(c.id)) {
      const n=session.preferences?.read(storageKey(c.id,key))?.[0]
      if(n!==undefined) {
        const restored=c.component==='Choice' ? c.options[n]?.value
          : c.component==='Toggle' ? n===1
            : n>=c.min && n<=c.max ? n : undefined
        if(restored!==undefined && !Object.is(restored,base)) {session.edits.set(c.id,{signature:key,value:restored})}
      }
    }
    const edit = session.edits.get(c.id)
    if (edit && edit.signature === key && validData(edit.value)) {set(data,path,edit.value)}
  }
  for (const c of doc.components) {
    if (c.component !== 'Scene') {continue}
    const items=hits(c.elements)
    const sceneKey = JSON.stringify(items.map(item=>[item.path,item.value]))
    if(!session.edits.has(c.id)) {
      const values:Data={}
      for(const index of session.preferences?.read(storageKey(c.id,sceneKey)) ?? []) {
        const item=items[index]
        if(item && !Object.is(get(doc.data,item.path),item.value)) {values[item.path]=item.value}
      }
      if(Object.keys(values).length) {session.edits.set(c.id,{signature:sceneKey,value:values})}
    }
    const change = session.edits.get(c.id)
    if (change && change.signature === sceneKey && object(change.value)) {
      for (const [path,value] of Object.entries(change.value)) {set(data,path,value)}
    }
    const save = (v:unknown) => items.flatMap(({path,value},index)=>object(v) && Object.is(v[path],value) ? [index] : [])
    entries.set(c.id,{signature:sceneKey,path:'',base:undefined,save})
  }
  function edit(id: string, value: unknown, scenePath?: string) {
    const entry = entries.get(id)
    if (!entry) {return}
    if (scenePath) {
      const previous = session.edits.get(id)
      const fields = previous?.signature === entry.signature && object(previous.value) ? {...previous.value} : {}
      if (Object.is(get(doc.data,scenePath),value)) {delete fields[scenePath]}
      else if(validData(value)) {fields[scenePath]=value}
      value = Object.keys(fields).length ? fields : undefined
    }
    const key=storageKey(id,entry.signature)
    if (Object.is(value,entry.base)) {
      session.edits.delete(id)
      session.preferences?.write(key)
    } else {
      session.edits.set(id,{signature:entry.signature,value})
      session.preferences?.write(key,entry.save(value))
    }
  }
  return {data, invalid, edit, entries}
}

/** Capture the visible tab and current values only. Charts expose the source series separately
 * so copying never concatenates SVG tick labels or emits sampled values as a fake table. */
export function snapshot(root: HTMLElement) {
  const lines: Array<string> = []
  for (const node of root.querySelectorAll<HTMLElement>('.cv-title,.cv-sub,.cv-cap,.cv-text,.cv-card > h5,.cv-list li,.cv-stat,.cv-slider,.cv-choice,.cv-toggle,.cv-chart,.cv-scene,table,[role=tab][aria-selected=true],.cv-hidden-note')) {
    if (node.closest('.cv-text table') || node.parentElement?.closest('.cv-stat,.cv-slider,.cv-choice,.cv-toggle,.cv-chart,.cv-scene')) {continue}
    if (node.hasAttribute('data-snapshot')) {lines.push(node.dataset.snapshot ?? ''); continue}
    if (node.matches('table')) {
      const rows = [...node.querySelectorAll('tr')].map(row => '| ' + [...row.cells].map(cell =>
        (cell.dataset.raw ?? cell.textContent ?? '').replaceAll('|',String.raw`\|`)).join(' | ') + ' |')
      const n = node.querySelectorAll('th').length
      rows.splice(1,0,'| ' + Array.from({length:n},()=>'---').join(' | ') + ' |')
      lines.push(rows.join('\n'))
    } else if (node.matches('.cv-choice,.cv-toggle,.cv-slider')) {
      const label = node.querySelector('.cv-ctl-lbl')?.textContent ?? ''
      const current = node.querySelector('output,[role=radio][aria-checked=true]')?.textContent
        ?? node.querySelector('[role=switch]')?.getAttribute('aria-checked')
      lines.push(label+' · '+(current ?? '—'))
    } else if (node.matches('.cv-stat')) {
      lines.push([...node.children].map(el=>el.textContent).join(' '))
    } else if (node.matches('.cv-scene')) {
      lines.push([...node.querySelectorAll('figcaption,text,[aria-pressed=true]')].map(el=>el.getAttribute('aria-label') ?? el.textContent).join(' '))
    } else {lines.push(node.textContent ?? '')}
  }
  return lines.filter(Boolean).join('\n\n')
}

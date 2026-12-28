import type { KbSelfCheckBlock } from '../../types'

export function checkIdentity(turn: string | undefined, id: string, block: KbSelfCheckBlock) {
  return JSON.stringify([turn, id, block.question, block.options, block.answer])
}

/**
 * Per-profile display preferences only. No model text, user text, choice
 * values, paths, component labels or snapshots go to renderer storage.
 * A compact key avoids writing schema contents to disk. It is not a secret.
 */
const checkPrefix = 'paper.check.v1.'
const prefix = 'paper.canvas.v1.'
const lifetime = 30 * 86_400_000
const limit = 128

function tag(value:string) {
  let a=2_166_136_261, b=5381
  for(let i=0;i<value.length;i++) {
    const n=value.charCodeAt(i)
    a=Math.imul(a^n,16_777_619)
    b=Math.imul(b,33)^n
  }
  return (a>>>0).toString(16).padStart(8,'0')+(b>>>0).toString(16).padStart(8,'0')
}

const chatPrefix = (chat:string, space=prefix) => space+tag(chat)+'.'
export const preferenceKey = (chat:string, identity:string) => chatPrefix(chat)+tag(identity)
function keys(start:string) {
  const result:Array<string>=[]
  for(let i=0;i<localStorage.length;i++) {
    const key=localStorage.key(i)
    if(key?.startsWith(start)) {result.push(key)}
  }
  return result
}
export function removePreferences(chat:string) {
  try {
    for(const key of [...keys(chatPrefix(chat)), ...keys(chatPrefix(chat, checkPrefix))]) {localStorage.removeItem(key)}
  } catch { /* Storage may be unavailable in a temporary profile. */ }
}

/** These keys are opaque. Only an authorized history row can supply the matching control definitions. */
export function savedCanvasChanges(chat:string) {
  const saved = new Map<string,string>()
  try {
    for (const key of keys(chatPrefix(chat))) {
      const row = localStorage.getItem(key)
      if (row && Number(row.split('\n',1)[0]) > Date.now()-lifetime) {saved.set(key,row)}
    }
  } catch { /* A restricted window can still export its in-memory views. */ }
  return saved
}

export class CanvasSyncError extends Error {
  constructor() {
    super('Some canvas views could not be restored. Retry or clear “Append current canvas views” to export the original answers.')
  }
}

function prune(space: string) {
  const recent:Array<{key:string; time:number}>=[]
  for(const key of keys(space)) {
    const time=Number(localStorage.getItem(key)?.split('\n',1)[0])
    if(!Number.isFinite(time) || time < Date.now()-lifetime) {localStorage.removeItem(key)}
    else {recent.push({key,time})}
  }
  for(const row of recent.sort((a,b)=>b.time-a.time).slice(limit)) {localStorage.removeItem(row.key)}
}

export class CanvasPreferences {
  private readonly key: string
  private rows = new Map<string,Array<number>>()
  private readonly space: string
  constructor(chat:string, identity:string, kind: 'canvas' | 'check' = 'canvas') {
    this.space = kind === 'check' ? checkPrefix : prefix
    this.key=chatPrefix(chat,this.space)+tag(identity)
    try {
      const saved=localStorage.getItem(this.key)
      if(!saved || saved.length>65_536) {return}
      const [stamp,json]=saved.split('\n')
      if(!json || !(Number(stamp)>Date.now()-lifetime)) {localStorage.removeItem(this.key);return}
      const parsed:unknown=JSON.parse(json)
      if(!Array.isArray(parsed)) {return}
      for(const pair of parsed) {
        if(Array.isArray(pair) && typeof pair[0]==='string' && /^[0-9a-f]{16}$/u.test(pair[0])
          && Array.isArray(pair[1]) && pair[1].length<=120 && pair[1].every(Number.isFinite)) {
          this.rows.set(pair[0],pair[1].map(Number))
        }
      }
    } catch { /* Unknown or malformed preferences are ignored. */ }
  }

  read(id:string) {return this.rows.get(tag(id))}
  write(id:string, values?: Array<number>) {
    const empty=this.rows.size===0
    const key=tag(id)
    if(!values?.length) {this.rows.delete(key)}
    else if(values.length<=120 && values.every(Number.isFinite)) {this.rows.set(key,values)}
    try {
      if(!this.rows.size) {localStorage.removeItem(this.key);return}
      localStorage.setItem(this.key,String(Date.now())+'\n'+JSON.stringify([...this.rows]))
      if(empty) {prune(this.space)}
    } catch { /* The in-memory session remains usable even at quota. */ }
  }
}

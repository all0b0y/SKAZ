import {appendFile, mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {BrowserWindow} from 'electron'
import {expect, it, vi} from 'vitest'
import {CHANNELS} from './channels'
import type {WorkTiming} from './paperContract'
import {registerPaperDesktop} from './paperDesktop'

type Listener=(...args:Array<unknown>)=>Promise<Array<WorkTiming> | null> | void
const fixture=vi.hoisted(()=>({
  root:'',
  handlers:new Map<string,Listener>(),
}))
vi.mock('electron',()=>{
  const {handlers}=fixture
  const register=(key:string,cb:Listener)=>handlers.set(key,cb)
  return {app:{getPath:()=>fixture.root,isPackaged:false},ipcMain:{handle:register,on:register},safeStorage:{},
    BrowserWindow:class {webContents={id:8}}}
})

it('CH-38 only exposes bounded relative intervals of a completed turn through the private work log',async()=>{
  fixture.root=await mkdtemp(join(tmpdir(),'paper-work-'))
  try {
    const window=new BrowserWindow()
    registerPaperDesktop(()=>window,true)
    const put=fixture.handlers.get(CHANNELS.paperTimings)!
    const read=fixture.handlers.get(CHANNELS.paperReadTimings)!
    const event={sender:{id:8},senderFrame:{parent:null}}
    const turn={startMs:7360,firstMs:7800,doneMs:7990,queued:true}
    const row={metric:'P36.codex',ms:8050,turn:{...turn,requestId:'private'},prompt:'private'}
    await put({...event,sender:{id:9}},[row])
    await put(event,[row,{metric:'P34.codex',ms:7800,turn},{metric:'P38.codex',ms:7360},
      {...row,metric:'P36.private'},{...row,turn:{...turn,firstMs:7359}}])
    const result=await read(event)
    expect(result).toEqual([
      {at:expect.any(Number),metric:'P36.codex',ms:8050},
      {at:expect.any(Number),metric:'P38.codex',ms:7360},
      {at:expect.any(Number),metric:'P34.codex',ms:7800},
      {at:expect.any(Number),metric:'P36.codex',ms:8050,turn},
    ])
    const file=join(fixture.root,'performance.jsonl')
    expect(await readFile(file,'utf8')).not.toMatch(/requestId|private|prompt/)
    await appendFile(file,JSON.stringify({...row,at:42,turn:{...turn,doneMs:9000,private:true}})+'\n')
    expect(await read(event)).toEqual([{at:42,metric:'P36.codex',ms:8050},...result??[]])
  } finally {
    fixture.handlers.clear()
    await rm(fixture.root,{recursive:true,force:true})
  }
})

import {execFile, execFileSync} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import {cpus, totalmem} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {format, parseArgs, promisify} from 'node:util';
import type {ElectronApplication, Page} from 'playwright';
import { environment, launch, makeProfile, python, ready, release, root, seedProfile } from '../smoke/desktop';
import type { Seed } from '../smoke/desktop';
import {stream} from './chat';
import {idle} from './idle';
import {endurance, navigation} from './navigation';
import {reader} from './reader';
import {video} from './video';
import {monitor} from './resources';
import {canInspectPeer, measureTransport} from './transport';

type Series = Record<string,Array<number>>;
const samples: Series={};
const invalid:Array<string>=[];
const sample=(metric:string,value:number)=>{
  if(!Number.isFinite(value)){throw Error('Non-numeric sample for '+metric);}
  (samples[metric]??=[]).push(value);
};
function summary(data:Series) {
  return Object.entries(data).sort(([a],[b])=>a.localeCompare(b)).map(([metric,values])=>{
    const sorted=[...values].sort((a,b)=>a-b);
    const n=sorted.length;
    const at=(p:number)=>Number(sorted[Math.ceil(n*p)-1]?.toFixed(4));
    return {metric,n,mean:Number((values.reduce((a,b)=>a+b,0)/n).toFixed(4)),p50:at(.5),p95:at(.95),p99:at(.99)};
  });
}
function flags(){
  const {values:v}=parseArgs({options:{
    ci:{type:'boolean'},long:{type:'boolean'},stress:{type:'boolean'},rate:{type:'string',default:'1'},frame:{type:'string'},
    rounds:{type:'string'},only:{type:'string'},ffmpeg:{type:'string'},output:{type:'string',default:'.dev/r053/perf.json'},
  }});
  const rounds=Number(v.rounds??(v.ci?'5':'20')),rate=Number(v.rate);
  if(!Number.isInteger(rounds)||rounds<1||rounds>1000||![1,4].includes(rate)){throw Error('Use --rounds 1..1000 and --rate 1|4');}
  const stages=['startup','navigation','chat','reader','idle','backend','memory','stress','video','transport'];
  const selected=v.only?.split(',')??stages.filter(stage=>{
    if(stage==='transport'){return canInspectPeer && rate===1;}
    if(stage==='memory'){return v.long&&!v.ci&&rate===1;}
    if(stage==='stress'){return v.stress;}
    if(stage==='video'){return !!v.ffmpeg&&!v.ci&&rate===1;}
    if(rate===4){return !['idle','backend','startup'].includes(stage);}
    return true;
  });
  if(selected.some(s=>!stages.includes(s))){throw Error('Unknown --only. Options: '+stages.join(','));}
  if(v.frame!==undefined && (!['on','off'].includes(v.frame)||!selected.includes('idle'))){throw Error('Use --frame on|off with idle');}
  return {ci:!!v.ci,long:!!v.long,resources:!v.ci&&rate===1,rounds,rate,selected,frame:v.frame,ffmpeg:v.ffmpeg,output:resolve(v.output)};
}

function power() {
  if(process.platform!=='darwin'){return 'unknown';}
  const info=execFileSync('/usr/bin/pmset',['-g','batt'],{encoding:'utf8'});
  return info.includes('AC Power')?'AC':info.includes('Battery Power')?'battery':'unknown';
}
function isSeries(value:unknown):value is Series {
  return !!value && typeof value==='object' && !Array.isArray(value)
    && Object.values(value).every((series:unknown)=>Array.isArray(series) && series.every(Number.isFinite));
}
async function script(dir:string,file:string,args:Array<string>){
  const {stdout}=await promisify(execFile)(python,[join(root,'paper/perf',file),join(dir,'data'),
    join(dir,'Documents','SKAZ'),...args],{env:environment(dir),cwd:root,maxBuffer:16*1024*1024});
  return stdout;
}

async function timedStart(dir:string, repeated:boolean) {
  const before=Date.now();
  const app=await launch(dir);
  try{
    const page=await ready(app,dir,'benchmark');
    await page.locator('textarea.cmp__field').first().waitFor({state:'visible'});
    await page.waitForFunction(()=>performance.getEntriesByName('paper-ready').length>0);
    const [frame,readyTime]=await page.evaluate(()=>['paper-shell','paper-ready'].map(k=>
      performance.timeOrigin+Number(performance.getEntriesByName(k)[0]?.startTime)));
    const name=repeated?'P02':'P01';
    sample(name+'.shell',Number(frame)-before);
    sample(name+'.ready',Number(readyTime)-before);
    sample(name+'.field',Date.now()-before);
  }finally{await app.close();}
}

async function session(seed:Seed,dir:string,rate:number,action:(app:ElectronApplication,page:Page)=>Promise<void>){
  const app=await launch(dir);
  try{
    const page=await ready(app,dir,seed);
    if(!page.url().startsWith('file:')){throw Error('Build the test bundle before measuring');}
    page.setDefaultTimeout(15_000);
    const session=await page.context().newCDPSession(page);
    try{
      await session.send('Emulation.setCPUThrottlingRate',{rate});
      await page.bringToFront();
      await action(app,page);
    }finally{
      // Teardown after a lost target must not hide the failed action.
      await session.detach().catch(()=>undefined);
    }
  }finally{await app.close();}
}
async function temporary(seed:Seed, action:(dir:string)=>Promise<void>){
  const dir=await makeProfile();
  try{await seedProfile(dir,seed);await action(dir);}
  finally{await release(dir);}
}

export async function run(){
  const opts=flags();
  const {rate,rounds,selected,ci,resources,output}=opts;
  const has=(s:string)=>selected.includes(s);
  const gates=new Map(Object.entries({
    'I01.frames':0,'I02.frequent_timers':0,'I03.requests':2,'I04.frames':0,'I04.animation_callbacks':0,
    'P05.snapshots':1,'P16.max_per_frame':1,'P17.ratio':2,'P19.follow_px':3,'P19.drift_px':3,
    'P21':.05,'P07.idle.renders':1,'P07.streaming.renders':1,
    'transport.connections':4,
  }));
  const host={cpu:cpus()[0]?.model,cores:cpus().length,ramGiB:totalmem()/2**30,platform:process.platform,
    rate,power:power(),start:new Date().toISOString()};
  process.stdout.write(format(host)+'\n');
  await mkdir(dirname(output),{recursive:true});
  async function save(){
    const table=summary(samples);
    const violations=table.filter(row=>{
      const limit=gates.get(row.metric);
      return limit!==undefined && (samples[row.metric]??[]).some(value=>value>limit);
    }).map(row=>row.metric);
    const data={host,stages:selected,syntheticAgent:has('chat'),invalid,violations,samples,table,powerEnd:power()};
    await writeFile(output,JSON.stringify(data,null,2)+'\n');
    const lines=['metric,n,mean,p50,p95,p99',...table.map(row=>Object.values(row).join(','))];
    await writeFile(output+'.csv',lines.join('\n')+'\n');
    return data;
  }
  async function stage(name:string,work:()=>Promise<void>){
    if(!has(name)){return;}
    process.stdout.write('Measuring '+name+'\n');
    try{await work();}
    catch(error){invalid.push(name);process.stderr.write(format(name,error)+'\n');}
    finally{await save();}
  }
  const backend=async(dir:string,stress=false)=>{
    const args=['--rounds',String(opts.long?Math.max(50,rounds):rounds)];
    if(stress){args.push('--stress');}
    const result:unknown=JSON.parse(await script(dir,'backend.py',args));
    if(!isSeries(result)){throw Error('Expected numeric series from backend.py');}
    for(const [k,series] of Object.entries(result)){
      if(stress && !k.startsWith('P31a')&&!k.startsWith('C07.stress')){continue;}
      for(const value of series){sample(k,value);}
    }
  };
  if(['startup','navigation','idle','backend','memory'].some(has)){
    process.stdout.write('Preparing 1,000 materials, 10,000 concepts, 25,000 fragments and 200 chats\n');
    await temporary('benchmark',async dir=>{
      await stage('startup',async()=>{
        // First launch of this profile. Does not flush the OS file cache.
        await timedStart(dir,false);
        for(let i=0;i<Math.min(5,rounds);i++){await timedStart(dir,true);}
        if(resources){await session('benchmark',dir,rate,async app=>{
          await sleep(10_000);
          await monitor(app,'P03',()=>sleep(10_000),sample);
        });}
      });
      await stage('navigation',()=>session('benchmark',dir,rate,(app,page)=>navigation(app,page,sample,rounds,resources)));
      await stage('idle',async()=>{
        await session('benchmark',dir,rate,(app,page)=>idle(app,page,sample,{ci,resources,frame:opts.frame,long:opts.long}));
        for(const mb of samples['C01.backend.mb']??[]){sample('M03',mb);}
      });
      await stage('memory',()=>session('benchmark',dir,rate,(app,page)=>endurance(app,page,(name,value)=>{
        sample(name,value);
        const n=samples[name]?.length ?? 0;
        if(name.endsWith('.total.mb') && n%300===0){
          process.stdout.write(name+' '+n+' s '+value.toFixed(1)+' MiB\n');
        }
      })));
      await stage('backend',()=>backend(dir));
    });
  }
  await stage('reader',()=>temporary('reader',dir=>session('reader',dir,rate,async(_app,page)=>{
    for(let i=0;i<Math.min(rounds,10);i++){await reader(page,sample);}
  })));
  await stage('video',()=>temporary('library',async dir=>{
    if(!opts.ffmpeg || !resources){throw Error('Use --ffmpeg /path/to/ffmpeg at native CPU speed for C10');}
    await script(dir,'video_seed.py',[resolve(opts.ffmpeg)]);
    await session('library',dir,rate,(app,page)=>video(app,page,sample));
  }));
  await stage('transport',()=>measureTransport(sample));
  await stage('chat',async()=>{
    for(let i=0;i<(opts.long||ci?1:Math.min(rounds,5));i++){
      await temporary('chat',dir=>session('chat',dir,rate,(app,page)=>stream(app,page,sample,opts)));
    }
  });
  await stage('stress',()=>temporary('chat',async dir=>{
    JSON.parse(await script(dir,'library_seed.py',['--stress']));
    await backend(dir,true);
  }));
  const final=await save();
  const rows=final.table.filter(row=>!/interval|observer|\.count|\.cpu_ms|\.initial_mb|\.final_mb/.test(row.metric));
  const table=['metric\tn\tmean\tp50\tp95\tp99',...rows.map(row=>Object.values(row).join('\t'))];
  process.stdout.write(table.join('\n')+'\n');
  process.stdout.write(format('Results',output, 'Invalid stages',invalid, 'Outside count/ratio targets',final.violations)+'\n');
  if(invalid.length||(ci&&final.violations.length)){process.exitCode=1;}
}

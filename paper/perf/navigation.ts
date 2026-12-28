import type { ElectronApplication, Page } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';
import {monitor} from './resources';

type Sample=(name:string,value:number)=>void;
const sections={
  materials:'.mt-row',
  wiki:'.wk-cell',
  chats:'.cmp__field',
};
async function navigate(page:Page,section:keyof typeof sections) {
  return page.locator('[data-rail='+section+']').evaluate(async (node,selector)=>{
    const start=performance.now();
    const button=node.closest<HTMLButtonElement>('button[data-rail]');
    if(!button||button!==node){throw Error('Missing section button');}
    button.click();
    return new Promise<number>((resolve,reject)=>{
      function painted() {
        const first=document.querySelector<HTMLElement>('.kb-main '+selector);
        if(first?.getClientRects().length){resolve(performance.now()-start);}
        else if(performance.now()-start>12_000){reject(Error('Missing first row: '+selector));}
        else {requestAnimationFrame(painted);}
      }
      requestAnimationFrame(painted);
    });
  },sections[section]);
}

// [perf:P31] includes input handling, debounce, transport, DOM change and frame boundary.
async function search(page:Page, q:string) {
  await page.locator('.kb-find').click();
  const field=page.locator('.ps input');
  const ms=await field.evaluate(async (node,query)=>{
    const input=node.closest<HTMLInputElement>('.ps input');
    const list=input?.closest('.ps')?.querySelector('.ps-list');
    if(!input||input!==node||!list){throw Error('Missing palette input or results');}
    // Only the new library rows count. The palette also draws commands, Ask,
    // settings and recent queries synchronously, before any request returns.
    const selector='.ps-row[data-group=materials],.ps-row[data-group=wiki]';
    const oldRows=new Set(list.querySelectorAll(selector));
    input.value=query;
    const start=performance.now();
    input.dispatchEvent(new InputEvent('input',{bubbles:true,data:query}));
    return new Promise<number>((resolve,reject)=>{
      const show=()=>{
        const match=[...list.querySelectorAll(selector)].some(row=>
          !oldRows.has(row) && row.querySelector('.t')?.textContent?.startsWith(query+' ') && row.getClientRects().length);
        if(input.value===query && match){resolve(performance.now()-start);}
        else if(performance.now()-start>8000){reject(Error('No search match'));}
        else {requestAnimationFrame(show);}
      };
      requestAnimationFrame(show);
    });
  },q);
  await field.press('Escape');
  return ms;
}

// [perf:P06] Scroll using elapsed time, not one fixed jump per callback. Give the
// observer its last delivery turn before taking the long-task count.
async function scroll(page:Page, duration:number) {
  return page.locator('.mt-row').first().evaluate(async (first,ms)=>{
    let panel=first.parentElement;
    while(panel && (panel.scrollHeight<=panel.clientHeight||!/(auto|scroll)/.test(getComputedStyle(panel).overflowY))){panel=panel.parentElement;}
    if(!panel){throw Error('No scrollable materials table');}
    const box=panel;
    const start=performance.now();
    let tasks=0,frames=0;
    const observer=new PerformanceObserver(events=>{tasks+=events.getEntries().length;});
    observer.observe({type:'longtask'});
    let moved=0;
    const elapsed=await new Promise<number>(resolve=>{
      function tick(now:number){
        const t=Math.max(now-start,0);
        const to=(1-Math.cos(t*Math.PI/2200))/2;
        box.scrollTop=to*Math.min(box.scrollHeight-box.clientHeight,4800);
        moved=Math.max(moved,box.scrollTop);
        frames++;
        if(t<ms){requestAnimationFrame(tick);}
        else {resolve(t);}
      }
      requestAnimationFrame(tick);
    });
    tasks+=observer.takeRecords().length;
    observer.disconnect();
    if(moved<100){throw Error('Materials did not scroll');}
    return {fps:(frames-1)*1000/elapsed,tasks};
  },duration);
}

export async function navigation(app:ElectronApplication,page:Page,sample:Sample,rounds:number,resources:boolean){
  for(const section of ['materials','wiki','chats'] as const){sample('P04.load',await navigate(page,section));}
  const terms=['Garden','Field','Лёд','Pollen','Climate','Геология','Ecology','Prism'];
  for(let i=0;i<rounds;i++){
    for(const section of ['materials','wiki','chats'] as const){sample('P04.cached',await navigate(page,section));}
    const term=terms[i%terms.length];
    if(!term){throw Error('Missing seeded search term');}
    const ms=await search(page,term);
    if(i>0||rounds===1){sample('P31.paint',ms);}
  }
  await navigate(page,'materials');
  const move=async()=>{
    const result=await scroll(page,10_000);
    sample('P06.fps',result.fps);
    sample('P06.longtasks',result.tasks);
  };
  if(resources){
    await monitor(app,'C06',move,sample);
    await sleep(1000);
    await monitor(app,'C06.after',()=>sleep(10_000),sample);
  } else {await move();}
}

export async function endurance(app:ElectronApplication,page:Page,sample:Sample){
  const journey=async()=>{
    await navigate(page,'materials');
    await scroll(page,1800);
    await navigate(page,'wiki');
    await search(page,'Garden');
    await navigate(page,'chats');
    await sleep(4000);
  };
  const cdp=await page.context().newCDPSession(page);
  const census=async(name:string)=>{
    // Sample at the same resting point, independently of the RSS sampler.
    // Do not force collection or keep handles to the page's nodes.
    const {metrics}=await cdp.send('Performance.getMetrics');
    for (const {name:key,value} of metrics) {
      if (['Documents','Nodes','JSEventListeners','LayoutObjects','Frames'].includes(key)) {
        sample(name+'.page.'+key,value);
      } else if (['JSHeapUsedSize','JSHeapTotalSize'].includes(key)) {
        sample(name+'.page.'+key+'_mib',value/1_048_576);
      }
    }
  };
  const cycle=async(name:string)=>{
    const end=performance.now()+1_800_000;
    while(performance.now()<end){
      await journey();
      await census(name);
    }
  };
  // Compare identical endpoints after each lazy section has loaded once.
  try {
    await cdp.send('Performance.enable');
    await journey();
    await census('M01');
    await monitor(app,'M01',()=>cycle('M01'),sample);
    await monitor(app,'M04',()=>cycle('M04'),sample);
  } finally {await cdp.detach().catch(()=>undefined);}
}

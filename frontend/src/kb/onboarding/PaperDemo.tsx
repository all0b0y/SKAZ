import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useZoo } from '../home/Animals';
import { PaperIcon } from '../paper/Icon';
import { useAgents } from '../state/context';
import { EngineBadge } from '../ui/EngineBadge';
import { useReducedMotion } from '../ui/motionLevel';
import type { Step } from './Onboarding';

const MSG = ['Compare ', '@Ebbinghaus 1885', ' and ', '@Murre 2015', ' on the first hour'];
const length=MSG.join('').length;
export const ease='cubic-bezier(.2,.8,.2,1)';
export function stagger(box:HTMLElement, selector:string,y:number,step:number,max:number,blur:number){
  [...box.querySelectorAll(selector)].slice(0,max).forEach((el,i)=>el.animate?.([
    {opacity:0, transform:`translateY(${y}px)`,filter:`blur(${blur}px)`},
    {opacity:1,transform:'none',filter:'blur(0)'}],{duration:380,delay:i*step*1000,easing:ease,fill:'backwards'}));
}
export function WelcomeArt(){
  const {on,species}=useZoo();
  const art=useRef<HTMLDivElement>(null);
  const reduced=useReducedMotion();
  useEffect(()=>{
    const box=art.current?.parentElement;
    if(!box || reduced){return;}
    box.querySelectorAll('.o50-w__pet').forEach((p,j)=>p.animate?.([
      {opacity:0,transform:`translate(${(j%2?1:-1)*60}px, -40px) scale(.6)`},{opacity:1,transform:'none'}],
      {duration:900,delay:200+j*160,easing:ease,fill:'backwards'}));
    stagger(box,'h1,p,.o50-w__acts,.o50-w__f',10,.08,14,6);
  },[reduced]);
  return <div ref={art} className="o50-w__art">{on&&species.slice(0,4).map((k,j)=>
    <span className="o50-w__pet" key={k} data-perch={k} data-size={16-j*2} data-cell="5" data-seed={j+21} style={{'--j':j} as CSSProperties}/>)}</div>;
}
export function PaperDemo({step}:{step:Step}){
  const {on,species}=useZoo();
  const agents=useAgents(s=>s.agents?.agents);
  const still=useReducedMotion();
  const [n,tick]=useState(0);
  const picker=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const delay=step==='lang'?70:step==='agent'?1600:step==='library'?650:0;
    if(still||!delay){return;}
    const timer=setInterval(()=>{
      if(!document.hidden){tick(i=>step==='lang'?(i>length+24?0:i+1):step==='library'?(i>9?0:i+1):i+1);}
    },delay);
    return ()=>clearInterval(timer);
  },[step,still]);
  useEffect(()=>{
    const rows=picker.current?.querySelectorAll<HTMLElement>('.o50d__row');
    const hl=picker.current?.querySelector<HTMLElement>('.o50d__hl');
    const r=rows?.[n%2]??rows?.[0];
    if(hl&&r){hl.style.transform=`translateY(${r.offsetTop}px)`;hl.style.height=r.offsetHeight+'px';}
  },[n,agents]);
  if(step==='lang'){
    let left=still?length:Math.min(n,length);
    return <div className="o50d o50d--ask"><div className="o50d__msg"><span className="o50d__typed">
      {MSG.map((t,i)=>{const part=t.slice(0,Math.max(0,left));left-=t.length;
        return t.startsWith('@')&&part.length===t.length?<mark key={i} className="m50-tok" data-type="material">{part}</mark>:part;
      })}</span><i className="o50d__caret"/></div>
      <div className="o50d__hint">Type <kbd>@</kbd> to hand the agent a paper, a wiki page or a deck.</div></div>;
  }
  if(step==='agent'){return <div className="o50d o50d--agent"><div className="o50d__pk" ref={picker}>
    {agents?.map(a=><div className="o50d__row" key={a.id}><EngineBadge engine={a.id}/><b>{a.name}</b><small>{a.current_model}</small></div>)}<i className="o50d__hl"/></div>
    <div className="o50d__hint">Under the message field: who answers, which model, how deep it thinks. Any chat can switch.</div></div>;}
  if(step==='library'){return <div className="o50d o50d--src"><div className="o50d__drop">
    {['PDF','Book','Link'].map((text,k)=><span key={text} className={'o50d__f'+(still||n>k?' is-in':'')} data-k={k}>{text}</span>)}
    <div className="o50d__tile"><PaperIcon name="folder-open"/><b>Memory research</b><span className="o50d__bar"><i style={{width:(still?72:Math.min(96,Math.max(0,(n-3)*18)))+'%'}}/></span><small>Reading · turning into wiki pages</small></div></div>
    <div className="o50d__hint">Drop papers, books, links or recordings. SKAZ reads them into a wiki of plain .md files.</div></div>;}
  if(step==='speech'){return <div className="o50d o50d--study"><div className="o50d__week">
    {['Mon','Tue','Wed','Thu'].map((d,k)=><span className="o50d__day" key={d}>{k!==1&&on&&<span data-perch={species[k%species.length]} data-size="10" data-cell="4" data-seed={k+2}/>}<small>{d}</small></span>)}</div>
    <div className="o50d__card"><small>Question</small><b>What did Ebbinghaus actually measure?</b></div>
    <div className="o50d__hint">Cards come from what you read. A few minutes a day; rest days count too.</div></div>;}
  return <div className="o50d o50d--ready">{on&&<div className="o50d__pets">{species.slice(0,3).map((k,j)=>
    <span key={k} data-perch={k} data-size={15-j*2} data-cell="5" data-seed={j+9}/>)}</div>}
    <div className="o50d__hint">Everything here can be changed later in Settings.</div></div>;
}

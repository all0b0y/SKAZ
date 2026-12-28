import { useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { BlockProps } from './types'
import './lineChartFormula.css'

// F1 uses equally spaced categories. A series is never sorted by value or
// interpolated between labels, including when the labels are time intervals.
const W=680, H=250, L=34, T=12, B=222
const strokes=[undefined, '8 5', '1 5']
const patterns=['solid','dashed','dotted']

function unevenTime(labels:Array<string>) {
  const times=labels.map(label=>{
    if (label==='сразу') {return 0}
    const match=/^(\d+(?:[.,]\d+)?)\s*(мин|ч|день|дня|дней)$/u.exec(label.toLowerCase())
    if (!match) {return Number.NaN}
    return Number(match[1]?.replace(',','.')) * (match[2]==='мин' ? 1 : match[2]==='ч' ? 60 : 1440)
  })
  const step=(times[1] ?? 0)-(times[0] ?? 0)
  return times.every(Number.isFinite) && times.some((v,i)=>Math.abs(v-(times[0] ?? 0)-step*i)>1e-6)
}

function axes({x:labels,unit,series}:BlockProps<'line_chart'>['block']) {
  const values=series.flatMap(s=>s.values)
  const min=Math.min(0,...values)
  const max=Math.max(unit==='%' ? 100 : 0,...values)
  // Normalise before subtracting: two finite values can span more than MAX_VALUE.
  const scale=Math.max(-min,max) || 1
  const lo=min/scale, hi=min===max ? 1 : max/scale
  const y=(v:number)=>B-(v/scale-lo)/(hi-lo)*(B-T)
  const ticks=Array.from({length:5},(_,i)=>{
    const value=(lo*(4-i)/4+hi*i/4)*scale
    const label=Number(value.toPrecision(6))
    return {label:Number.isFinite(label)?String(label):value.toExponential(2),y:B-(B-T)*i/4}
  })
  const left=Math.max(L,...ticks.map(t=>t.label.length*7+12))
  const step=(W-left-24)/Math.max(1,labels.length-1)
  return {left,ticks,step,x:(i:number)=>left+i*step,y}
}

function short(text:string,limit:number) {
  const chars=Array.from(text)
  return chars.length>limit ? chars.slice(0,limit-1).join('')+'…' : text
}

function Tip({x,y,lines}:{x:number;y:number;lines:Array<string>}) {
  const width=Math.max(48,...lines.map(s=>s.length*7+10))
  const height=22+(lines.length-1)*17
  const left=Math.max(0,Math.min(W-width,x-width/2))
  const top=y-height-12 < 0 ? y+12 : y-height-12
  return <g className="tip" pointerEvents="none">
    <rect x={left} y={top} width={width} height={height} rx="7"/>
    {lines.map((line,i)=><text key={i} x={left+width/2} y={top+15+i*17} textAnchor="middle">{line}</text>)}
  </g>
}

export default function LineChart({block,refs}:BlockProps<'line_chart'>) {
  const {series,x:labels,unit}=block
  const {left,ticks,step,x,y}=axes(block)
  const [focus,select]=useState<number>()
  const [hover,point]=useState<number>()
  const last=labels.length-1
  const index=Math.min(hover ?? focus ?? 0,last)
  const active=focus!==undefined || hover!==undefined
  const multi=series.length>1
  const name=block.title || series.map(s=>s.label).join(', ')
  const suffix=unit && unit!=='%' ? '\u00a0'+unit : unit ?? ''
  const values=series.map(s=>s.values[index]+suffix)
  const lines=series.map((s,i)=>s.label+' '+values[i])
  const labelLimit=(i:number)=>Math.min(i===last ? 7 : i===0 ? 8 : 24,Math.max(3,Math.floor((step-6)/7)))
  const tip=series.map((s,i)=>multi ? short(s.label,24)+' '+values[i] : values[i] ?? '')
  const label=labels[index] ?? ''
  if (label.length>labelLimit(index)) {tip.unshift(short(label,60))}
  function move(e:KeyboardEvent<HTMLDivElement>) {
    const next=e.key==='Home'?0:e.key==='End'?last:
      e.key==='ArrowLeft'||e.key==='ArrowDown'?index-1:
        e.key==='ArrowRight'||e.key==='ArrowUp'?index+1:undefined
    if (next===undefined) {return}
    e.preventDefault()
    point(undefined)
    select(Math.max(0,Math.min(last,next)))
  }
  return <>
    <div className="b54-ln" role="slider" tabIndex={0} aria-label={name} aria-valuemin={1} aria-valuemax={labels.length}
      aria-valuenow={index+1} aria-valuetext={[label,...lines].join(', ')} onKeyDown={move}
      onFocus={()=>select(index)} onBlur={()=>select(undefined)}>
      <svg viewBox={'0 0 '+W+' '+H} role="img" aria-label={name}>
        {ticks.map((t,i)=><g key={i}>
          <line className="ax" x1={left} x2={W-10} y1={t.y} y2={t.y}/>
          <text x={left-8} y={t.y+4} textAnchor="end">{t.label}</text>
        </g>)}
        {series.map((s,j)=><path key={s.id} className="l" strokeDasharray={strokes[j]}
          d={'M'+s.values.map((v,i)=>x(i).toFixed(1)+' '+y(v).toFixed(1)).join('L')}/>)}
        {labels.map((text,i)=><g key={i} data-current={active && index===i ? '' : undefined}
          onMouseEnter={()=>point(i)} onMouseLeave={()=>point(undefined)} onClick={()=>select(i)}>
          <rect className="hit" x={x(i)-(i===0?12:step/2)} y={T}
            width={i===0 || i===last ? step/2+12 : step} height={B-T}/>
          {series.map(s=><circle key={s.id} className="p" cx={x(i)} cy={y(s.values[i] ?? 0)} r="4.5"/>)}
          <text x={x(i)} y={B+20} textAnchor="middle">{short(text,labelLimit(i))}</text>
        </g>)}
        {active && <Tip x={x(index)} y={y(series[0]?.values[index] ?? 0)} lines={tip}/>}
      </svg>
    </div>
    <div className="b54-leg">
      {unevenTime(labels) ? <span>Шкала времени неравномерная</span> : unit && <span>{unit}</span>}
      <span className="sp"/>
      {series.map((s,i)=><span key={s.id}>
        {multi && <span aria-hidden="true" style={{width:18,borderTop:'2px '+patterns[i]+' currentColor'}}/>}
        {s.label} {refs(s)}
      </span>)}
    </div>
  </>
}

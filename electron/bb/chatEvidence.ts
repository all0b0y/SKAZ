import type { BbChatMessage } from '../../frontend/src/api/bbChat';
import type { KbCitePart, KbPagePart } from '../../frontend/src/api/kb/types.gen';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import type { BbSourceRef } from './chatTimeline';
import { record } from './capabilityValues';
import type { CapabilityObject, CapabilityValue } from './capabilityValues';
import { retainActions } from './evidenceFragments';

const prefix='SKAZ local evidence v1 ';
const money=/^\d{1,12}(?:\.\d{1,2})?$/u;
const count=/^\d+(?:, \d+){0,7}$/u;
const limit=/^(?:<=|>=|==|<|>) \d{1,12}(?:\.\d{1,2})?$/u;
const natural=(n:CapabilityValue|undefined):n is number=> typeof n==='number' && Number.isSafeInteger(n) && n>=0;
const strings=(v:CapabilityValue|undefined):v is Array<string>=>Array.isArray(v) && v.every(s=>typeof s==='string');
const material=/^⟦m:(mat-[A-Za-z0-9_-]{1,96}):seg-([1-9]\d{0,8})⟧$/u;
const page=/^⟦p:(pg-[A-Za-z0-9-]{1,80})#(c-[A-Za-z0-9-]{1,120})⟧$/u;
const source=(s:string)=>material.test(s)||page.test(s);
type Link = KbCitePart | KbPagePart;

function aggregateOf(raw: string | undefined) {
  if (!raw?.startsWith(prefix)) {return;}
  try {return record(record(JSON.parse(raw.slice(prefix.length)))?.aggregate)??undefined;}
  catch {return;}
}

function keyOf(part:Link) {
  return part.type==='cite' ? '⟦m:'+part.citation.material_id+':seg-'+part.citation.seg+'⟧'
    : '⟦p:'+part.page.id+'#'+part.block_id+'⟧';
}

/** Resolve all inputs again, including uncited rows and headers. Raw export
 * deliberately skips ordinary timeline links and must take this path too. */
export async function aggregateLinks(infoByReceipt:ReadonlyMap<string,string>, binding:BbChatBinding,
  api:BbChatBindings, current:()=>void) {
  const needed=new Set<string>();
  const found=new Map<string,Link>();
  for (const raw of infoByReceipt.values()) {
    const info=aggregateOf(raw);
    if (!info || info.verified!==true || !strings(info.refs)) {continue;}
    for (const token of info.refs) {needed.add(token);}
    if (strings(info.sources)) {for (const token of info.sources) {needed.add(token);}}
  }
  const refs:Array<BbSourceRef>=[];
  const pages:Array<string>=[];
  for (const token of needed) {
    const match=material.exec(token);
    if (match?.[1]) {refs.push({material_id:match[1],seg:Number(match[2])});}
    else if (page.test(token)) {pages.push(token);}
  }
  for (let offset=0;offset<refs.length;offset+=100) {
    const batch=refs.slice(offset,offset+100);
    current();
    const items=await api.resolveSources(binding,batch).catch(()=>[]);
    current();
    for (const citation of items) {
      if (!citation.available || citation.deleted_at || citation.quote_status==='unavailable') {continue;}
      if (!batch.some(r=>r.material_id===citation.material_id && r.seg===citation.seg)) {continue;}
      const link:Link={type:'cite',citation};
      found.set(keyOf(link),link);
    }
  }
  if (api.resolveAnswerParts) {
    for (let offset=0;offset<pages.length;offset+=100) {
      const batch=pages.slice(offset,offset+100);
      const id='aggregate-sources-'+offset;
      current();
      const items=await api.resolveAnswerParts(binding,[{id,text:batch.join('\n')}]).catch(()=>[]);
      current();
      for (const part of items.find(item=>item.id===id)?.parts??[]) {
        if (part.type!=='page' || part.available===false || !part.block_id) {continue;}
        const key=keyOf(part);
        if (batch.includes(key)) {found.set(key,part);}
      }
    }
  }
  return found;
}

export function suppress(reply:BbChatMessage, denied = true) {
  // A user stop also discards private fragments. Keep its original stop notice.
  const missingSources=reply.state==='done'||reply.state==='streaming';
  reply.parts=[];
  reply.state='interrupted';
  reply.failure=null;
  reply.saved_page_id=null;
  if (reply.bbAssistant) {
    const {turnId,requestId,inputSeq}=reply.bbAssistant;
    reply.bbAssistant={turnId,requestId,inputSeq,withheld:true,fragments:[]};
    if (missingSources && denied) {reply.bbAssistant.withheldReason='sources';}
  }
}

function currency(label:string) {
  if (/^(?:USD|\$|доллар[а-я]*)$/iu.test(label)) {return 'USD';}
  if (/^(?:EUR|€|евро)$/iu.test(label)) {return 'EUR';}
  if (/^(?:RUB|₽|руб[а-я]*)$/iu.test(label)) {return 'RUB';}
  return label.toUpperCase();
}

function proposedAmount(question:string|undefined,unit:string) {
  // Only consult the restored user text after verifying the calculation and
  // its sources. The model-facing metadata does not contain the suggested price.
  const value=question?.trim().match(/(?:^|\s)([$€₽]?)\s*(\d+(?:[.,]\d+)?)\s*(доллар[а-я]*|руб[а-я]*|евро|usd|eur|rub|[$€₽])?[.?!]*$/iu);
  if (!value?.[2] || [value[1],value[3]].some(x=>x&&currency(x)!==currency(unit))) {return;}
  return Number(value[2].replace(',','.'));
}

function checkedSummary(info:CapabilityObject,original?:string) {
  const {verified,statistic,unit,value,cutoff,objects,missing,take,limits,refs,ru,ambiguous}=info;
  if(verified!==true || !natural(objects) || !natural(missing) || !natural(take)
      || missing>=objects || !take || take>objects-missing || !strings(limits)
      || !strings(refs) || !refs.length || !refs.every(source)
      || typeof unit!=='string' || !/^(?:[A-Za-z]{3}|[€$₽])?$/u.test(unit)
      || typeof value!=='string' || typeof cutoff!=='string') {return;}
  const amount=(n:string)=>unit?n+' '+unit:n;
  const population=ru?'Размер выборки — '+objects+'.':'Comparable records: '+objects+'.';
  const coverage=missing ? (ru?' Цена известна для '+(objects-missing)+'. Расчёт относится только к ним.':
    ' Prices are known for '+(objects-missing)+'. Only these records enter the calculation.'):'';
  let answer:string;
  if(statistic==='count') {
    if(!count.test(value)||!limits.every(l=>limit.test(l))) {return;}
    const results=value.split(', ');
    if(limits.length!==results.length || results.some(n=>Number(n)>objects-missing)){return;}
    answer=limits.map((what,i)=> {
      const label=ru ? what.replace('==','Ровно').replace('<=','Не дороже').replace('>=','Не дешевле')
        .replace('<','Дешевле').replace('>','Дороже') : what.replace('==','=').replace('<=','≤').replace('>=','≥');
      return amount(label)+' — '+results[i]+(ru?' из ':' of ')+(objects-missing)+'.';
    }).join('\n');
  } else {
    if(!money.test(value)||!money.test(cutoff)){return;}
    if(statistic==='linear'&&natural(info.percentile)&&info.percentile<=100){
      answer=ru?info.percentile+'-й процентиль по линейной интерполяции — '+amount(value)+'.':
        'Linearly interpolated percentile '+info.percentile+' — '+amount(value)+'.';
    } else if(statistic==='rank'){
      answer=ru?'Значение на позиции '+take+' по возрастанию — '+amount(value)+'.':
        'Nearest rank '+take+' in ascending order gives '+amount(value)+'.';
    } else if(statistic==='mean'||statistic==='cutoff'){
      answer=statistic==='mean' ? (ru?'Средняя цена — ':'Mean price — ')+amount(value)+'. ': '';
      answer+=(ru?'Размер группы — '+take+', нижняя граница — ':
        'Group size '+take+', minimum price — ')+amount(cutoff)+'.';
      const prices=info.prices;
      if(statistic==='mean'&&strings(prices)&&prices.length===take&&take>1&&take<=12&&prices.every(s=>/^\d{1,14}$/u.test(s))){
        answer+='\n\n('+prices.map(n=>String(Number(n)/100)).join(' + ')+') / '+take+' = '+amount(value)+'.';
      }
      if(info.ties==='identifier'){answer+=ru?' При равенстве выбран меньший идентификатор.':' Ties were resolved by ID.';}
      if(info.ties==='all'){answer+=ru?' Включены все равные пограничной цене.':' All tied records were included.';}
      const proposed=proposedAmount(info.compare===true ? original :
        typeof info.claim==='string' ? info.claim : undefined,unit);
      if(!missing&&!ambiguous&&proposed!==undefined&&Number.isFinite(proposed)){
        const agrees=proposed===Number(value);
        answer=(ru?(agrees?'Да. ':'Нет. '):(agrees?'Yes. ':'No. '))+answer;
      }
    } else {return;}
  }
  return {summary:answer+'\n\n'+population+coverage,statistic,value,unit,missing,ambiguous,refs,objects,take,
    comparison:info.compare===true||Boolean(info.claim)};
}

// Only a simple, directly labelled result is comparable. Tables, ranges,
// extra claims, swapped measures and unsupported formats use the checked report.
function matches(text:string,proof:NonNullable<ReturnType<typeof checkedSummary>>) {
  if(proof.statistic!=='mean'||proof.ambiguous||proof.missing||proof.comparison){return false;}
  const plain=text.replaceAll(/[*_~]/gu,'').replaceAll(/(?<=\d)[\u00a0\u202f ](?=\d{3}\b)/gu,'');
  const statement=plain.match(/(?:средн(?:яя|ее)|mean|average)(?: (?:цена|стоимость|тариф|price|rate|fee|часа|значение)){0,3}\s*(?:—|=|:|is|составляет)?\s*[$€₽]?(\d+(?:[.,]\d+)?)(?!\d)/iu);
  if(!statement?.[1]||Number(statement[1].replace(',','.'))!==Number(proof.value)){return false;}
  const head=plain.slice(0,statement.index).trim();
  const suffix=plain.slice((statement.index??0)+statement[0].length).trim().replace(/[.]$/u,'');
  if(suffix.toUpperCase()!==proof.unit.toUpperCase()||/[$€₽]/u.test(statement[0])){return false;}
  if(!head){return true;}
  const group=head.match(/^Из (\d+) [\p{L}-]+ выбраны (две|два|\d+)\.$/iu);
  return !!group && Number(group[1])===proof.objects &&
    (/^дв[ае]$/iu.test(group[2]??'')?2:Number(group[2]))===proof.take;
}

/** Receipt metadata can only come from the private SKAZ input for this exact turn.
 * It is never interpreted as markdown, executable code or a new reference. */
export function filterEvidence(messages:Array<BbChatMessage>,infoByReceipt:ReadonlyMap<string,string>,
  links:ReadonlyMap<string,Link>, changed:ReadonlySet<string>,originals?:ReadonlyMap<string,string>):void {
  for(const message of messages){
    const turn=message.bbAssistant;
    if(message.role!=='assistant'||!turn?.requestId||!['streaming','done'].includes(message.state)){continue;}
    const aggregate=aggregateOf(infoByReceipt.get(turn.requestId));
    if(!aggregate){continue;}
    const dependencies=aggregate.sources??aggregate.refs;
    if (changed.has(turn.requestId) || (aggregate.verified===true &&
      (!strings(dependencies) || !dependencies.length || !dependencies.every(k=>links.has(k)) ||
       !strings(aggregate.refs) || !aggregate.refs.length || !aggregate.refs.every(k=>links.has(k))))) {
      suppress(message);
      continue;
    }
    const proof=checkedSummary(aggregate,originals?.get(turn.requestId));
    const tools=message.parts.filter(p=>p.type==='tool'||p.type==='permission'||p.type==='question');
    if(message.state==='streaming'){
      retainActions(message);continue;
    }
    const prose=message.parts.filter(p=>p.type==='text').map(p=>p.text).join(' ');
    const cites=message.parts.filter((p):p is Link=>
      ((p.type==='cite'&&p.citation.available&&p.citation.quote_status!=='mismatch'&&
        p.citation.claim_status!=='contradicted') || (p.type==='page'&&p.available!==false)) &&
      !!proof?.refs.includes(keyOf(p)));
    const keep=proof&&matches(prose,proof)&&message.parts.every(p=>p.type==='text'||tools.some(t=>t===p)||cites.some(c=>c===p));
    const fallback=aggregate.ru?'Независимая проверка расчёта не прошла. Итоговое число не подтверждено.':
      'The independent calculation did not pass verification. The result is unconfirmed.';
    if (!keep) {
      retainActions(message);
      message.parts.push({type:'text',text:proof?.summary??fallback});
    }
    for (const ref of new Set(proof?.refs)) {
      const link=links.get(ref);
      if (link && (!keep || !cites.some(c=>keyOf(c)===ref))) {message.parts.push(link);}
    }
  }
}

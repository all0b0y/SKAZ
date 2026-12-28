import { describe, expect, it } from 'vitest';
import type { BbChatMessage } from '../../frontend/src/api/bbChat';
import type { KbCitePart } from '../../frontend/src/api/kb/types.gen';
import { filterEvidence } from './chatEvidence';

const checked = {verified:true, statistic:'mean', value:'420', unit:'USD', cutoff:'390', take:2,
  missing:0, objects:20, refs:['⟦m:mat-1:seg-1⟧'], ru:true, limits:[], ambiguous:false};
const verifiedLinks=new Map<string,KbCitePart>([['⟦m:mat-1:seg-1⟧',{type:'cite',citation:{
  material_id:'mat-1',seg:1,available:true,material_title:'Document',page:null,start_ms:null,end_ms:null,
}}]]);
function message(text:string):BbChatMessage {
  return {role:'assistant',state:'done',parts:[{type:'text',text}],id:'test',input:null,
    seq:1,engine:'opencode',model:null,created_at:'',saved_page_id:null,failure:null,
    bbAssistant:{requestId:'first',turnId:'t',fragments:[]}};
}
function apply(text:string,aggregate:unknown=checked){
  const msg=message(text);
  const untouched=message('unchanged');
  untouched.bbAssistant!.requestId='next';
  filterEvidence([msg,untouched],new Map([['first','SKAZ local evidence v1 '+JSON.stringify({aggregate})]]),verifiedLinks,new Set());
  expect(untouched.parts[0]).toEqual({type:'text',text:'unchanged'});
  return msg.parts.map(part=>part.type==='text'?part.text:'').join('');
}
describe('checked survey presentation',()=>{
  it('compares a price only against this receipt’s restored user question',()=>{
    const records=new Map([['first','SKAZ local evidence v1 '+JSON.stringify({aggregate:{...checked,compare:true}})]]);
    const trial=(question:string,key='first')=>{
      const msg=message('Unverified draft');
      filterEvidence([msg],records,verifiedLinks,new Set(),new Map([[key,question]]));
      return msg.parts.find(part=>part.type==='text')?.text;
    };
    expect(trial('Правда ли, что цена была 250 долларов?')).toMatch(/^Нет\./u);
    expect(trial('Правда ли, что цена была 420 USD?')).toMatch(/^Да\./u);
    expect(trial('Was the price $420?')).toMatch(/^Да\./u);
    expect(trial('Правда ли, что цена была 420 евро?')).not.toMatch(/^(Да|Нет)\./u);
    expect(trial('Правда ли, что цена была 420?','other')).not.toMatch(/^(Да|Нет)\./u);
  });
  it('keeps an unrelated receipt visible even when another aggregate has lost a dependency',()=>{
    const first=message('Unverified draft 999');
    const second=message('Another calculation');
    second.bbAssistant!.requestId='second';
    const data=new Map([['first','SKAZ local evidence v1 '+JSON.stringify({
      aggregate:{...checked,sources:['⟦m:mat-1:seg-1⟧','⟦m:mat-2:seg-2⟧']}})],
      ['second','SKAZ local evidence v1 '+JSON.stringify({aggregate:checked})]]);
    filterEvidence([first,second],data,verifiedLinks,new Set());
    expect(first).toMatchObject({state:'interrupted',parts:[],bbAssistant:{withheld:true,withheldReason:'sources'}});
    expect(JSON.stringify(second)).toContain('420 USD');
  });
  it('protects the measure even when the right number is mentioned elsewhere',()=>{
    expect(apply('Средняя цена 999. Пример цены 420.')).not.toContain('999');
    expect(apply('Среднее 390, порог 420.')).toContain('420 USD');
    expect(apply('Цена 4200.')).not.toContain('4200');
  });
  it('preserves grounded prose',()=>{
    const text='Из 20 студий выбраны две. Средняя цена — 420 USD.';
    expect(apply(text)).toBe(text);
  });
  it('separates a later comparison from the verified selection and amount',()=>{
    const wrong='Да. Средняя цена — 420 USD.';
    expect(apply(wrong,{...checked,claim:'250 долларов'})).toMatch(/^Нет\. Средняя цена — 420 USD/);
    expect(apply('Нет.',{...checked,claim:'420 долларов'})).toMatch(/^Да\. Средняя цена — 420 USD/);
    expect(apply('Да.',{...checked,claim:'420 долларов',missing:1})).not.toMatch(/^(Да|Нет)\./u);
    expect(apply('Средняя цена — 420 USD в другом регионе.')).not.toContain('другом регионе');
    expect(apply('Средняя цена — 420 USD. В выплатах такая же.')).not.toContain('выплатах');
  });
  it('does not present calculator failures or a partial sample as complete',()=>{
    expect(apply('Средняя 420',{verified:false,ru:true})).not.toContain('420');
    expect(apply('Средняя 420',{...checked,missing:2})).toContain('18');
  });
  it('labels ambiguous results and separates counts from money',()=>{
    expect(apply('420 USD',{...checked,ambiguous:true})).toContain('390');
    const counts=apply('wrong',{...checked,statistic:'count',value:'2, 0',limits:['== 8','== 7']});
    expect(counts).toContain('8 USD');
    expect(counts).not.toContain('2 USD');
  });
  it('leaves ordinary answers and stopped tasks alone',()=>{
    const stopped=message('cancelled');stopped.state='cancelled';
    filterEvidence([stopped],new Map([['first','SKAZ local evidence v1 '+JSON.stringify({aggregate:checked})]]),verifiedLinks,new Set());
    expect(stopped.parts).toEqual([{type:'text',text:'cancelled'}]);
    expect(apply('Пример из учебника.',null)).toBe('Пример из учебника.');
  });
});

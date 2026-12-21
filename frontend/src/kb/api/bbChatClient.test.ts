import { expect, it } from 'vitest';
import type { BbChatAssistant, BbChatMessage } from '../../api/bbChat';
import { mergeBbChatMessages, refreshBbChatMessages } from './bbChatClient';

function reply(text: string, seq: number, meta: Partial<BbChatAssistant> = {}): BbChatMessage {
  return {id:'reply', role:'assistant', engine:'opencode', model:null, state:'done', input:null,
    failure:null, saved_page_id:null, created_at:'2026-01-02T00:00:00.000Z', seq,
    parts:text ? [{type:'text',text}] : [],
    bbAssistant:{turnId:'turn', requestId:'first', fragments:[{id:'p'+seq, sourceSeqStart:seq,
      sourceSeqEnd:seq, partStart:0, partEnd:1}], ...meta}};
}

const raw = reply('Unverified value', 1);
const withheld = {...reply('',2,{withheld:true,fragments:[]}), state:'interrupted' as const};
const checked = reply('Independently checked', 2, {replaced:true,fragments:[]});

it.each([false,true])('keeps authorization and verification decisions intact across page order (reversed %s)', reverse => {
  const join = (a:BbChatMessage,b:BbChatMessage) => reverse ?
    mergeBbChatMessages([b],[a]) : mergeBbChatMessages([a],[b]);
  expect(join(raw,withheld)).toEqual([withheld]);
  expect(join(raw,checked)).toEqual([checked]);
  expect(join(checked,withheld)).toEqual([withheld]);
});

it('keeps a partial snapshot from appending earlier unverified fragments to a replacement', () => {
  for (const selected of [checked,withheld]) {
    const partial = {...selected,bbAssistant:{...selected.bbAssistant!,beforePartial:true}};
    expect(refreshBbChatMessages([raw],[partial])).toEqual([partial]);
    expect(refreshBbChatMessages([partial],[raw])).toEqual([partial]);
  }
  const stopped = {...reply('',2,{fragments:[]}), state:'interrupted' as const};
  expect(mergeBbChatMessages([raw],[stopped])).toEqual([stopped]);
});

it('lets a verified final replace a masked stream without retaining the masked or original fragments', () => {
  const pending = {...checked,state:'streaming' as const,parts:[]};
  const final = reply('Verified prose',3,{bbLocalEvidence:{
    read:3,matched:3,verified:true,failed:false,partial:false,
  }});
  expect(refreshBbChatMessages([pending],[raw])).toEqual([pending]);
  expect(refreshBbChatMessages([pending],[final])).toEqual([final]);
});

it('retains both ordinary fragments and the latest evidence without mixing receipts', () => {
  const tail = reply('Final answer', 2, {beforePartial:true,
    bbLocalEvidence:{read:1,matched:1,partial:false,failed:false,verified:false}});
  const [joined] = mergeBbChatMessages([raw],[tail]);
  expect(joined?.parts).toEqual([...raw.parts,...tail.parts]);
  expect(joined?.bbAssistant?.bbLocalEvidence).toEqual(tail.bbAssistant?.bbLocalEvidence);
  const other = reply('Second answer', 3, {requestId:'other'});
  expect(mergeBbChatMessages([raw],[other])).toEqual([other]);
});

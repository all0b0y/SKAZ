import {expect, it} from 'vitest';
import type {BbChatMessage} from '../../frontend/src/api/bbChat';
import {retainActions} from './evidenceFragments';
import {projectMaterialActivity} from './materialActivity';

function answer(): BbChatMessage {
  const parts:BbChatMessage['parts'] = [
    {type:'text',text:'UNVERIFIED'},
    {type:'question',id:'q',engine:'opencode',question:'Continue?',options:[],allow_other:true,
      status:'pending',answer:null},
    {type:'text',text:'PRIVATE'},
    {type:'tool',name:'tool',call_id:'call',label:'Tool',status:'done'},
    {type:'permission',id:'p',kind:'mcp_call',engine:'opencode',page_id:null,title:'Confirm',status:'allowed',
      auto:false,reason:null,changes:[],summary:{added:0,changed:0,removed:0,user_notes_untouched:true}},
    {type:'text',text:'DRAFT'},
  ];
  return {role:'assistant',state:'streaming',parts,id:'reply',seq:1,input:null,
    engine:'opencode',model:null,created_at:'',saved_page_id:null,failure:null,
    bbAssistant:{turnId:'turn',requestId:'receipt',fragments:parts.map((p,i)=>({
      id:'item-'+i, callId:p.type==='tool'?'call':undefined,
      sourceSeqStart:i+1, sourceSeqEnd:i+1, partStart:i, partEnd:i+1,
    }))}};
}

it('keeps only the action parts, their native range and their identity when prose is masked', async () => {
  const message=answer();
  retainActions(message);
  expect(message.parts.map(p=>p.type)).toEqual(['question','tool','permission']);
  expect(message.bbAssistant).toMatchObject({requestId:'receipt',replaced:true,fragments:[
    {id:'item-1',partStart:0,partEnd:1}, {id:'item-3',partStart:1,partEnd:2,sourceSeqStart:4,callId:'call'},
    {id:'item-4',partStart:2,partEnd:3},
  ]});
  const event={type:'item/completed',threadId:'thread',scope:{kind:'turn',turnId:'turn'},seq:4,
    data:{item:{type:'toolCall',id:'call',status:'completed',tool:'skaz_search',durationMs:71}}};
  await projectMaterialActivity({events:{list:async()=>[event]}},'thread',6,[message],async()=>[]);
  expect(message.parts[1]).toMatchObject({type:'tool',name:'skaz_search',duration_ms:71});
  expect(JSON.stringify(message)).not.toMatch(/UNVERIFIED|PRIVATE|DRAFT/u);
});

it('does not attach a removed fragment to the new checked answer', () => {
  const message=answer();
  message.state='done';
  message.bbAssistant!.fragments=[
    {id:'group',sourceSeqStart:1,sourceSeqEnd:4,partStart:0,partEnd:4},
    {id:'invalid',sourceSeqStart:5,sourceSeqEnd:6,partStart:4,partEnd:50},
  ];
  retainActions(message);
  message.parts.push({type:'text',text:'Checked answer'});
  expect(message.bbAssistant?.fragments).toMatchObject([{id:'group',partStart:0,partEnd:2}]);
});

import { expect, it } from 'vitest';
import { readTurnOutcomes } from './chatPages';
import { projectChatRows } from './chatTimeline';
import type { KbFailure } from '../../frontend/src/api/kb/types.gen';

const options = { engine:'codex' as const, threadId:'thread', model:null, live:false, resolveSources:async () => [] };
const row = { id:'one', turnId:'turn', threadId:'thread', sourceSeqStart:3,sourceSeqEnd:4,createdAt:10 };
const message = { ...row, kind:'conversation', role:'assistant', text:'Partial reply' };

it('shows the kind of failure for the bound turn without forwarding raw provider diagnostics', async () => {
  const event = { type:'turn/completed',scope:{kind:'turn',turnId:'turn'},threadId:'thread',seq:5,
    data:{status:'failed',error:{message:'Rate limit exceeded. Private context'}} };
  const failures = new Map<string,KbFailure>();
  const outcomes = await readTurnOutcomes({ events:{ list:async () => [
    {...event, threadId:'unrelated',data:{status:'failed',error:{message:'Authentication failed'}}},event,
  ] } },'thread',{rows:[message], maxSeq:5,timelinePage:{olderCursor:null}}, failures);
  const result = await projectChatRows([message],{ ...options,turnOutcomes:outcomes,failures });
  expect(result[0]).toMatchObject({state:'failed', failure:{kind:'limit',message:'The agent reached its usage limit.'}});
  expect(JSON.stringify(result)).not.toMatch(/Private|Authentication/);
});

it.each([['Connection timed out','network'], ['authentication required','auth'], ['unrecognized issue','other']])(
  'classifies an error before the first answer as %s without displaying the raw payload', async (detail, kind) => {
    const result = await projectChatRows([{...row,kind:'system',systemKind:'error',title:'Request failed',
      detail:detail + ' Private context'}], options);
    expect(result[0]).toMatchObject({role:'system',parts:[],state:'failed',failure:{kind}});
    expect(JSON.stringify(result)).not.toContain('Private context');
  });

it('separates the OpenCode startup timeout from a connection failure during a reply', async () => {
  const detail = 'Command timed out after 15000ms. Private context';
  const issue = {...row,kind:'system',systemKind:'error',title:'Request failed',detail};
  const reasons: Array<string> = [];
  const opencode = {...options, engine:'opencode' as const, warn:(reason:string) => reasons.push(reason)};
  const startup = await projectChatRows([issue], opencode);
  expect(startup[0]?.failure?.message).toBe('OpenCode didn’t start. Try again.');
  expect(reasons).toEqual(['OpenCode startup failed (timeout).']);
  expect(JSON.stringify([startup, reasons])).not.toContain('Private context');
  for (const result of [
    await projectChatRows([issue], options),
    await projectChatRows([{...issue, detail:'Network connection lost'}], opencode),
    await projectChatRows([{...message,id:'partial'}, issue], opencode),
  ]) {
    expect(result.at(-1)?.failure?.message).toBe('The connection to the agent failed.');
  }
});

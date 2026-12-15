import type { ElectronApplication, Page } from 'playwright';
import { CHANNELS } from '../../electron/channels';
import type { BridgeRequest, KbDeckStudyResult, KbStudyShelfEntry } from '../src/types';
import { expect, studyTest as test } from './fixture';

// Start with the study fixture's own local questions and citations. Replace the
// entire request channel in this disposable process before any answer is entered.
async function prepareFeedback(page:Page, app:ElectronApplication, channel:string) {
  await page.locator('[data-rail=study]').click();
  const quiz = page.locator('.sm-test').filter({hasText:'Garden quiz'});
  const id = await quiz.getAttribute('data-id');
  if (!id) {throw new Error('Missing local quiz');}
  const start = '/kb/study/decks/' + id + '/study';
  const section = '/kb/paper/study/section';
  const snapshot = await page.evaluate(async paths => {
    const shelf = await window.skaz.request<Array<KbStudyShelfEntry>>({
      method:'GET', path:paths.section, query:{section:'tests',limit:37},
    });
    if (!shelf.ok) {throw new Error(shelf.detail);}
    const opened = await window.skaz.request<KbDeckStudyResult>({method:'POST',path:paths.start,body:{mode:'all'}});
    if (!opened.ok) {throw new Error(opened.detail);}
    return {entry:shelf.data[0], opened:opened.data};
  }, {start, section});
  const {entry, opened} = snapshot;
  const question = opened.study.questions[3];
  if (entry?.page_id !== id || question?.type !== 'open' || opened.study.result) {
    throw new Error('Expected the fresh four-question Garden quiz');
  }
  const path = '/kb/study/' + opened.study.id;
  await app.evaluate(({ipcMain}, config) => {
    const block = config.opened.study;
    const q = block.questions[3];
    if (!q) {throw new Error('Missing open question');}
    const calls:Array<unknown> = [];
    Object.assign(globalThis, {paperQuizCalls:calls});
    let polls = 0;
    const success = {ok:true,status:200};
    ipcMain.removeHandler(config.channel);
    ipcMain.handle(config.channel, (_event, input:BridgeRequest) => {
      const {method,body} = input;
      if (method === 'POST' && input.path === config.start) {return {...success,data:config.opened};}
      if (method === 'GET' && input.path === config.section && input.query?.section === 'tests') {
        return {...success,data:[{...config.entry,last_correct:block.result?.correct,
          last_total:block.result?.total,last_finished:new Date().toISOString()}]};
      }
      if (method !== 'GET' || input.path === config.path) {calls.push({method,path:input.path,body});}
      if (method === 'POST' && input.path === config.path + '/check-open' &&
          body && typeof body === 'object' && 'text' in body && typeof body.text === 'string') {
        q.response = {text:body.text,choices:[],checking:true,checked:false,score:null,verdict:null,
          missing:null,comment:null,error:null};
        return {...success,data:block};
      }
      if (method === 'GET' && input.path === config.path && q.response?.checking) {
        polls++;
        if (polls === 1) {return {ok:false,status:503,detail:'Offline check interrupted'};}
        if (polls === 2) {return {...success,data:block};}
        q.response = {...q.response,checking:false,checked:true,score:0.5,status:'almost',verdict:'partly',
          review:{comment:'You named the colour. Add the petal count.',model_answer:[],also_right:[],
            ideas:[{id:'traits',text:'Three blue petals',citations:q.citations,status:'partial',
              yours:q.response.text,why:null,why_basis:null,why_citations:[],by_user:false,recheck:null,rechecking:false}]}};
        return {...success,data:block};
      }
      if (method === 'POST' && input.path === config.path + '/finish' && q.response?.checked) {
        block.result = {correct:0.5,total:block.total,mistakes:block.total,partly:1,
          rows:block.questions.map(item => ({id:item.id,score:item.response?.score ?? null,status:item.response?.status ?? null}))};
        return {...success,data:block};
      }
      return {ok:false,status:404,detail:'Outside the offline quiz fixture'};
    });
  }, {channel,opened,entry,start,path,section});
  return {quiz,path,item:question.id};
}

test('open answer retries only the interrupted read and keeps partial credit in review', async ({page,app}) => {
  const {quiz,path,item} = await prepareFeedback(page,app,CHANNELS.request);
  await quiz.click();
  const fourth = page.getByLabel('Question 4', {exact:true});
  await fourth.click();
  const answer = page.getByLabel('Your answer');
  const check = page.locator('[data-act=tst-check]');
  const text = 'The petals are blue.';
  await expect(check).toBeDisabled();
  await answer.fill(text);
  await expect(check).toContainText('Ask the agent to check');
  await check.click();
  await expect(answer).toBeDisabled();
  await expect(check).toContainText('The agent is reading your answer');
  await expect(page.locator('[data-act=tst-skip]')).toBeDisabled();
  await expect(fourth).toBeDisabled();
  await page.keyboard.press('Enter');
  await expect(page.locator('.toast')).toContainText('Offline check interrupted');
  await expect(answer).toHaveValue(text);
  await page.locator('.tst-acts').getByRole('button',{name:'Retry'}).click();
  await expect(check).toBeDisabled();
  const feedback = page.locator('.tst-said[data-v=partly]');
  await expect(feedback).toContainText('Almost, in the agent’s opinion. You named the colour. Add the petal count.');
  await expect(fourth).toHaveAttribute('data-s','partly');
  await expect(page.locator('.tst-src blockquote')).toContainText('The iris has three petals');
  await expect(page.locator('.tst-cite')).toContainText('Botany notebook');
  await page.locator('[data-act=tst-finish]').click();
  await expect(page.locator('.tst-res__n b')).toHaveText('0.5');
  await expect(page.locator('.tst-res__p')).toContainText('One open answer is almost there');
  await expect(page.locator('.tst-sum li[data-v=skipped]')).toHaveCount(3);
  const row = page.locator('.tst-sum li[data-v=partly]');
  await expect(row).toContainText('Describe the flower');
  await row.getByText('Almost').click();
  await expect(answer).toHaveValue(text);
  await expect(answer).toBeDisabled();
  await expect(feedback).toContainText('Add the petal count.');
  await page.locator('[data-act=tst-finish]').click();
  await page.locator('.tst-res').getByText('Done').click();
  const read = {method:'GET',path};
  expect(await app.evaluate(() => {
    const state:object = globalThis;
    return 'paperQuizCalls' in state ? state.paperQuizCalls : undefined;
  })).toEqual([
    {method:'POST',path:path + '/check-open',body:{item_id:item,text}},
    read, read, read,
    {method:'POST',path:path + '/finish'},
  ]);
});

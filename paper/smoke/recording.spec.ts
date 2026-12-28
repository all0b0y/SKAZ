import { test, expect } from './fixture';

declare global {
  var paperReleaseRecordingFolder:(()=>void)|undefined;
}

test('consent and device denial return to idle, without accessing a microphone', async({page,app})=>{
  // A palette command can precede the response that identifies the default folder.
  await app.evaluate(()=>{
    const original=globalThis.fetch;
    const gate=new Promise<void>(release=>{globalThis.paperReleaseRecordingFolder=release;});
    globalThis.fetch=async(input,init)=>{
      const url=new URL(typeof input==='string'?input:'url' in input?input.url:input.href);
      if(url.hostname==='127.0.0.1' && url.pathname==='/kb/recordings/defaults'){await gate;}
      return original(input,init);
    };
  });
  await page.reload();
  await page.evaluate(()=>{
    const refusal = new DOMException('No microphone for this test.', 'NotAllowedError');
    const deny = async()=>{ throw refusal; };
    navigator.mediaDevices.getDisplayMedia = deny;
    navigator.mediaDevices.getUserMedia = deny;
  });
  await page.locator('.kb-find').click();
  await page.locator('.ps-row').filter({hasText:'Record a lecture'}).click();
  await expect(page.locator('.ps')).toHaveCount(0);
  await app.evaluate(()=>globalThis.paperReleaseRecordingFolder?.());
  await expect(page.locator('.toast')).toContainText('privacy');
  await page.evaluate(async()=>{
    const reply=await window.skaz.request({method:'PUT',path:'/kb/settings/speech',body:{provider:'local_whisper',cloud_consent:false}});
    if(!reply.ok){throw new Error(reply.detail);}
  });
  const record=page.locator('.kb-rec').getByRole('button',{name:'Record',exact:true});
  await record.click();
  await page.locator('.recp [data-act=rec-start]').click();
  await expect(page.locator('.toast')).toContainText('No microphone');
  await expect(record).toBeEnabled();
  await expect(page.locator('.kb-rec')).toHaveAttribute('data-state','idle');
});

test('record controls, folder, pause, refile, resume and playback with a silent input', async({page})=>{
  // Exercise the real AudioWorklet, transport and file store. No speech or ASR claim.
  await page.evaluate(async()=>{
    const speech=await window.skaz.request({method:'PUT',path:'/kb/settings/speech',body:{provider:'local_whisper',cloud_consent:false}});
    if(!speech.ok){throw new Error(speech.detail);}
    const audio=new AudioContext(),silence=audio.createMediaStreamDestination();
    await audio.resume();
    navigator.mediaDevices.getUserMedia=async()=>silence.stream.clone();
    navigator.mediaDevices.getDisplayMedia=async()=>silence.stream.clone();
  });
  const rec=page.locator('.kb-rec');
  await expect(rec.locator('.t54-rec')).toHaveCount(0);
  await expect(rec.locator('button')).toHaveCount(1);
  await rec.getByRole('button',{name:'Record',exact:true}).click();
  const pop=page.locator('.recp');
  await pop.locator('[data-act=rec-mic]').click();
  await page.getByRole('menuitemradio',{name:'Default microphone'}).click();
  const system=pop.locator('[data-act=rec-sys]');
  if(await page.evaluate(()=>window.skaz.systemAudioSupported)){
    await expect(system).toBeEnabled();
    const before = await system.getAttribute('aria-checked');
    await system.click();
    await expect(system).not.toHaveAttribute('aria-checked',String(before));
    await system.click();
    await expect(system).toHaveAttribute('aria-checked',String(before));
  } else {await expect(system).toBeDisabled();}
  await pop.locator('.recp__new').click();
  const name=pop.getByLabel('New folder name');
  await name.fill('Discard me');
  await name.press('Escape');
  await pop.locator('.recp__new').click();
  await name.fill('Lecture demo');
  await name.press('Enter');
  await expect(pop.locator('.recp__into')).toHaveText('Lecture demo');
  await expect(pop.getByRole('radio',{name:/Lecture demo/})).toHaveAttribute('aria-checked','true');
  await pop.locator('[data-act=rec-start]').click();
  await expect(rec).toHaveAttribute('data-state','on');
  await expect(rec.locator('.t54-rec .kb-recdot')).toHaveCSS('animation-name','none');
  await expect(rec.locator('.rec-clock')).not.toHaveText('00:00');
  await rec.getByRole('button',{name:'Pause'}).click();
  await expect(rec).toHaveAttribute('data-state','paused');
  const stopped=await rec.locator('.rec-clock').innerText();
  await rec.getByLabel('Save to Lecture demo. Change folder').click();
  await pop.getByRole('radio',{name:/Inbox/}).click();
  await expect(rec.getByLabel('Save to Inbox. Change folder')).toBeVisible();
  await expect(pop).toHaveCount(0);
  await rec.getByRole('button',{name:'Resume'}).click();
  await expect(rec).toHaveAttribute('data-state','on');
  await expect(rec.locator('.rec-clock')).not.toHaveText(stopped);
  await rec.getByRole('button',{name:'Stop and save'}).click();
  await expect(rec).toHaveAttribute('data-state','idle');
  await expect(rec.locator('.t54-rec')).toHaveCount(0);
  await page.locator('.toast').getByRole('button',{name:'Open'}).click();
  await expect(page.locator('.kb-main')).toContainText('Recording');
  await expect(page.locator('.kb-app')).toHaveAttribute('data-section','materials');
});

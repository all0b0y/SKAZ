import { test as base, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { launch, makeProfile, ready, release, seedProfile } from './desktop';
import type { Seed } from './desktop';

function fixture(seed:Seed) {
  return base.extend<{dir:string;app:ElectronApplication;page:Page}>({
    dir: async ({baseURL: _baseURL},provide)=>{
      const dir=await makeProfile();
      try { await seedProfile(dir,seed); await provide(dir); }
      finally { await release(dir); }
    },
    app: async ({dir},provide)=>{
      const app=await launch(dir);
      try { await provide(app); }
      finally {
        // A native discard alert blocks Playwright's main-process connection.
        // Surface it as a failure, even though only this disposable profile is closed.
        let unexpected=false;
        app.process().stderr?.on('data',(chunk:Buffer)=>{
          if(chunk.toString().includes('PAPER_UNEXPECTED_QUIT_ALERT')){unexpected=true;}
        });
        await app.evaluate(({dialog})=>{
          dialog.showMessageBoxSync=()=>{
            process.stderr.write('PAPER_UNEXPECTED_QUIT_ALERT\n');
            return 1;
          };
        });
        await app.close();
        expect(unexpected,'Unexpected discard alert at shutdown').toBe(false);
      }
    },
    page: async ({dir,app},provide,testInfo)=>{
      const page=await ready(app,dir,seed);
      // Silence only this disposable window, including event cues and media.
      await app.evaluate(({BrowserWindow})=>{
        for(const window of BrowserWindow.getAllWindows()){window.webContents.setAudioMuted(true);}
      });
      const failures:Array<string>=[];
      page.on('pageerror',error=>failures.push(error.message));
      page.setDefaultTimeout(12_000);
      try { await provide(page); }
      finally {
        if((failures.length || testInfo.status!==testInfo.expectedStatus) && !page.isClosed()){
          await testInfo.attach('window',{body:await page.screenshot(),contentType:'image/png'});
        }
      }
      expect(failures,'Uncaught renderer errors').toEqual([]);
    },
  });
}
export const test=fixture('library');
export const chatTest=fixture('chat');
export const studyTest=fixture('study');
export const readerTest=fixture('reader');
export const onboardingTest=fixture('onboarding');
export {expect};

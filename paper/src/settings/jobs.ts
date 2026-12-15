import type { KbJob } from '../types';
import { get, invalidate } from '../shared/network';
import { isPageHidden } from '../shared/visibility';

// Export and "Run now" acknowledge a job before its notification exists.
// Follow just that job across section changes. A hidden window can wait.
export async function refreshOnCompletion(initial: KbJob) {
  let job = initial;
  let delay = 350;
  try {
    while (job.state === 'queued' || job.state === 'running') {
      await new Promise<void>(resolve => { window.setTimeout(resolve, delay); });
      while (isPageHidden()) {
        await new Promise<void>(resolve => {
          document.addEventListener('paper-visibility', () => resolve(), {once:true});
        });
      }
      job = await get<KbJob>('/kb/jobs/' + encodeURIComponent(initial.id));
      delay = Math.min(15_000, delay * 2);
    }
  } catch {
    // A library switch or restart may retire the job. Re-read the current feed.
  }
  invalidate('notifications:page:');
  invalidate('notifications:feed');
  if (initial.kind === 'connections') {invalidate('wiki:');}
}

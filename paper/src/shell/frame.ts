import { isMac } from './keys';

/** The static window: a sidebar card, the bar above the sheet, the sheet and the reader beside it.
 * It exists before React does, so sections can fill its slots through portals from their first render.
 * Only React writes inside the slots. */
const html = `<div class="kb-app" data-motion="full" data-side="open" data-aside="closed">
  <aside class="kb-sb" aria-label="Sidebar">
    <div class="kb-sb__wide">
      <div class="kb-lights" aria-hidden="true"></div>
      <div class="kb-sb__top"></div>
      <div class="kb-side" role="group" aria-label="Panel"><div class="kb-side__in"></div></div>
      <div class="kb-sb__foot"></div>
    </div>
    <div class="kb-sb__mini"></div>
  </aside>
  <div class="kb-col">
    <header class="kb-titlebar">
      <div class="kb-titlebar__mid" id="tb-mid"></div>
      <div class="kb-titlebar__right"><div class="kb-rec" id="kb-rec"></div></div>
    </header>
    <div class="kb-body">
      <main class="kb-main"><div class="view"></div></main>
      <aside class="kb-aside" aria-label="Reader"><div class="kb-aside__sheet"></div></aside>
    </div>
  </div>
</div>`;

export function mountFrame(host: HTMLElement) {
  host.innerHTML = html;
  const app = host.querySelector<HTMLElement>('.kb-app');
  // Only macOS draws its window buttons over the page. Elsewhere the card starts with the wordmark.
  if (app) {app.dataset.lights = String(isMac);}
}

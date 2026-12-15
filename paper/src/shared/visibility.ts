/** A debugger can keep Chromium "visible" even when macOS has minimized the window. */
export function isPageHidden() {
  return document.hidden || document.documentElement.dataset.hidden === 'true';
}

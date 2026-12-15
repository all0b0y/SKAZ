import { isPageHidden } from '../shared/visibility'

// Keep the supplied pulse and caret keyframes. Sampling the paused animation
// avoids asking Chromium to composite the window at 60 Hz for a single dot.
// The clock shares the pulse timer and still reports whole seconds.
export function sampleActivity(node: HTMLElement, cadence: number, clock?: () => void) {
  let visible = false
  let disposed = false
  let timer: number | undefined
  const start = performance.now()
  function update() {
    window.clearInterval(timer)
    if (disposed || !visible || isPageHidden()) {return}
    const [animation] = node.getAnimations()
    if (!animation && !clock) {return}
    const tick = () => {
      if (animation) {animation.currentTime = performance.now() - start}
      clock?.()
    }
    tick()
    timer = window.setInterval(tick, animation ? cadence : 1000)
  }
  const observer = new IntersectionObserver(entries => {
    visible = !!entries.at(-1)?.isIntersecting
    update()
  })
  observer.observe(node)
  document.addEventListener('paper-visibility', update)
  return () => {
    disposed = true
    observer.disconnect()
    window.clearInterval(timer)
    document.removeEventListener('paper-visibility', update)
  }
}

import type { Ink } from './sheet'

// Canvas needs resolved colors, including the theme's light-dark() and color-mix().
export function readInk(el: HTMLElement): Ink {
  const sample = document.createElement('i')
  const container = el.parentElement ?? el
  container.append(sample)
  const color = (value: string) => {
    sample.style.color = value
    return getComputedStyle(sample).color
  }
  try {
    return {
      text: color('var(--kb-text)'),
      muted: color('var(--kb-muted)'),
      soft: color('color-mix(in srgb, var(--kb-muted) 48%, var(--kb-bg))'),
      paper: color('var(--kb-bg)'),
      accent: color('var(--kb-accent)'),
    }
  } finally {
    sample.remove()
  }
}

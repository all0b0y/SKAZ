interface Drawing {
  k: string
  vi: number
  x: number
  y: number
  vx: number
  ph: number
  th: number
  size: number
}
export const species: Record<string, {label: string, span: number}>
export function mount(home: HTMLElement, config: {on: boolean, species: Array<string>, size: string, count: string}, calm: boolean, signal: AbortSignal): void
export function thumbs(parent: HTMLElement, dark: boolean): void
export function sprite(ctx: CanvasRenderingContext2D, drawing: Drawing, cell: number, dark: boolean, width: number, height: number, alpha?: number): number
export function mountPerch(host: HTMLElement, k: string, dark: boolean, calm: boolean, signal: AbortSignal): void

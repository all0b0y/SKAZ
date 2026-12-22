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
export interface ZooStats {
  frames: number
  draws: number
  skipped: number
  running: boolean
  animals: number
  waiting: number
  leaving: number
  bytes: number
}
export interface ZooController {
  stats(): ZooStats
  leaveNow(): void
  act(): void
}
export function mount(home: HTMLElement, config: {on: boolean, species: Array<string>, size: string, count: string, pond?: boolean}, calm: boolean, signal: AbortSignal): ZooController | null
export function dropDrawings(): void
export function thumbs(parent: HTMLElement, dark: boolean): void
export function sprite(ctx: CanvasRenderingContext2D, drawing: Drawing, cell: number, dark: boolean, width: number, height: number, alpha?: number): number
export function mountPerch(host: HTMLElement, k: string, dark: boolean, calm: boolean, signal: AbortSignal): void

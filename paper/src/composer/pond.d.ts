export interface PondView {
  w: number
  h: number
  shore: number
  cell: number
  t: number
  night: boolean
  tint: {water: string, reed: string, moon: string}
  veil: (x: number, y: number, low?: number) => number
}
/** Where the water begins on a sheet of this height, on the grid. `clear` is the lowest point that has to stay above it. */
export function shoreOf(h: number, clear: number, cell: number): number
export function drawPond(ctx: CanvasRenderingContext2D, view: PondView): void

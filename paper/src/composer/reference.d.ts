import type { RefKind } from './references'
import type { BbTokenCounts } from '../types'

export function scramble(el: HTMLElement, word: string): void
export function stopScramble(el: HTMLElement): void
export const SCOPES: Array<['all' | RefKind,string]>
export const TYPE_WORD: Record<string,string>
export function surname(by:string): string
export function trunc(text: string, n: number): string
export function fuzzy(q: string, text: string): {s:number,at:Array<number>} | null
export function fitMirror(field: HTMLTextAreaElement, mirror: HTMLDivElement): void
export function flyTitle(token: Element | null, from: DOMRect | undefined, title: string): void

interface PlanView<T = unknown> { stopped: boolean, steps: Array<{st: string, rm?: boolean, row: T}> }
export function summary(plan: PlanView): string
export function nowStep<T>(plan: PlanView<T>): {row:T} | undefined
export function isDone(plan: PlanView): boolean
export function plural(n: number, one: string, many: string): string

interface Context {used:number, window:number, last:{output?:number | null}}
export const ROWS: Array<[keyof BbTokenCounts,string]>
export const num: Intl.NumberFormat
export function kfmt(n: number): string
export function pct(usage: Context): number
export function level(p: number): string
export function state(usage: Context): string
export function label(usage: Context): string
export function enter(node: HTMLElement | null): void

export function pillTo(pop: HTMLElement, animate: boolean): void
export function fitHeight(pop: HTMLElement, animate: boolean): void
export function animateDetails(sheet: HTMLElement): void
export interface Flight {id: string, rect: DOMRectReadOnly}
export function captureRows(pop: HTMLElement): Array<Flight>
export function flyInto(row: HTMLElement, sources: Array<Flight>, ids: Array<string>): void

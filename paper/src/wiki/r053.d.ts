import type { KbAnnotation, KbClip } from '../types';
import type { Kind } from './data';
import type { Tool } from './Annotations';

export const WIKI_ORDER: Array<Kind>;
export const STATUS: Record<'strong' | 'open' | 'disputed' | 'fixed', [string, string]>;
export const dotsN: (count: number, max?: number) => string;
export const COLORS: Array<[KbAnnotation['color'],string]>;
export type Options<T extends string> = Array<[T, string, string]>;
export const PAPER_TOOLS: Options<Tool>;
export const IMAGE_TOOLS: Options<'hand' | 'text' | 'area'>;
export const SLIDE_TOOLS: Options<'text' | 'area'>;
export const RATES: Array<number>;
export const fmt: (seconds: number) => string;
export const KIND_LABEL: Record<KbClip['target']['kind'], string>;
export const titleOf: (text: string) => string;
export const chapterAt: (video: { chapters: Array<[number,string]> }, time: number) => number;
export const textIn: (root: HTMLElement, area: DOMRect) => string;
export const wireWipe: (figure: HTMLElement | null) => void;
export const diffParts: (before: string, after: string) => Record<'pre' | 'del' | 'ins' | 'post', string>;
export const toolButtons: <T extends string>(options: Options<T>, selected: T) => string;

export const selectionButtons: (mode: 'saved' | 'draft' | 'selection', color: KbAnnotation['color']) => string;
export const redrawButton: string;
export const areaButtons: string;
export const textInside: (root: HTMLElement, element: HTMLElement, selected?: (range:Range) => void) => string;
type Pose = {x:number; y:number; s:number};
export function photoFit(view: HTMLElement, photo: HTMLElement, rotation: number): Pose;
export function photoZoom(pose: Pose, d: number, x: number, y: number): Pose;

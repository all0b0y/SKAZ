import type { KbDeckRequest, KbStudyGradeIn, KbStudyQuestion } from '../types';

type Grade = KbStudyGradeIn['grade'];
export const DAYS: ReadonlyArray<string>;
export const DIR: Record<Grade, [number, number]>;
export const LABEL: Record<KbStudyQuestion['type'], string>;
export const KEY: (index:number) => string;
export const word: Record<'right'|'wrong'|'partly'|'skipped',string>;
export const grades: ReadonlyArray<[Grade, string, string]>;
export const counts: ReadonlyArray<[number, string]>;
export const kinds: ReadonlyArray<[KbDeckRequest['kind'], string]>;
export function meter(value:number, n?:number):string;
export function sparkHTML(data:{recall:Array<number|null>;target:number}):string;
export function forecastHTML(data:{forecast:Array<number>}, days:Array<string>):string;

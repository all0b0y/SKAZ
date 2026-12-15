export const TONE: Record<string, string>;
export const OPEN: Record<string, string>;
export const DAY: (when: string) => string;
export const DAYS: Array<string>;
export function header(unread:number):string;
export function tabs(f:string, decisions:number):string;
export function side(f:string, unread:number, decisions:number, rules:Array<boolean>):string;
export function clearHTML():string;

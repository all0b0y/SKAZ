import type {KbFolder} from '../types';
type Phase='idle'|'on'|'paused';
export function clock(sec:number):string;
export function rec(state:Phase,sec:number,folder:string):string;
export function recordingOptions(state:Phase,folders:Array<KbFolder>,opts:{folder:string;mic:string;system:boolean;lang:string}):string;

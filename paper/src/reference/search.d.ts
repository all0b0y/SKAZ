import type {go} from '../shared/state';
import type {KbStudyOverview} from '../types';
export const template:string;
export function open(box:HTMLElement,controls:{
  initialQuery?:string; go:typeof go; record:()=>void; close:()=>void;
  measure:(ms:number)=>void; error:(error:unknown)=>void;
  pending:(visible:boolean)=>void;
  load:(q:string)=>Promise<{degraded:boolean;elapsed:number}>; overview:()=>Promise<KbStudyOverview>;
}):()=>void;

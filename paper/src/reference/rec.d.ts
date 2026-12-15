import type {KbFolder} from '../types';
export function recording(state:'idle'|'on'|'paused',sec:number,folders:Array<KbFolder>,opts:{folder:string;mic:string;system:boolean;lang:string}):{html():string;recpHTML():string;clock():string};
export function draw(host:HTMLElement,levels:Array<number>,samples:Float32Array):void;

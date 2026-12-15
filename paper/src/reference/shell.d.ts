import type { Section } from '../shared/state';
export function mount(app:HTMLElement):void;
export function activate(section:Section,ready:boolean,unread:number):void;
export function waiting(on:boolean):void;

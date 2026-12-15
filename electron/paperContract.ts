import type { KbQuestionPart } from '../frontend/src/api/kb/types.gen';

// Use the chat engine of the bound turn. Stored provider events have no engine field.
export type PaperQuestion = Omit<KbQuestionPart, 'engine'> & { messageId: string };

export type Timing = { metric: string; ms: number };
export type Preference = 'atLogin' | 'onTop';
export interface PaperDesktop {
  copyText(text:string):Promise<void>;
  onSession(ready:()=>void):()=>void;
  onHidden(change:(hidden:boolean)=>void):()=>void;
  preferences(): Promise<Record<Preference, boolean>>;
  setPreference(name: Preference | 'glass', enabled: boolean): Promise<boolean>;
  openProject(): Promise<void>;
  timings(items: Array<Timing>): void;
}

import type { KbQuestionPart } from '../frontend/src/api/kb/types.gen';
import type { BbLiveAssistantText } from '../frontend/src/api/bbChat';

export type PaperChatChange = 'steps' | 'state' | 'interactions' | 'product' | 'plan' | 'background';
// Absence of both payloads requests reconciliation after a reconnect or a missed event.
export type PaperChatListener = (chatId: string, text?: BbLiveAssistantText, changes?: ReadonlyArray<PaperChatChange>) => void;

// Use the chat engine of the bound turn. Stored provider events have no engine field.
export type PaperQuestion = Omit<KbQuestionPart, 'engine'> & { messageId: string };

/** All offsets describe one completed turn, relative to the send gesture. */
export type TurnTiming = { startMs: number; firstMs?: number; doneMs: number; queued: boolean };
export type Timing = { metric: string; ms: number; turn?: TurnTiming };
export type WorkTiming = Timing & { at: number };
export type Preference = 'atLogin' | 'onTop';
export interface PaperDesktop {
  draft?(key: string, value?: string | null): Promise<string | null>;
  warmup(): Promise<void>;
  bbPhase(): Promise<string>;
  copyText(text:string):Promise<void>;
  onSession(ready:()=>void):()=>void;
  onHidden(change:(hidden:boolean)=>void):()=>void;
  preferences(): Promise<Record<Preference, boolean>>;
  setPreference(name: Preference | 'glass', enabled: boolean): Promise<boolean>;
  setTheme(source: 'system' | 'light' | 'dark'): Promise<void>;
  openProject(): Promise<void>;
  timings(items: Array<Timing>): void;
  readTimings(): Promise<Array<WorkTiming> | null>;
}

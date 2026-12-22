import { useSyncExternalStore } from 'react';
import type { KbCitation } from '../types';
import { mark } from './metrics';
import { chime, silence } from './sound';

export type Section = 'chats' | 'materials' | 'wiki' | 'graph' | 'study' | 'explore' | 'notifications' | 'settings';
export type Route = { s: Section; p: Record<string, string> };
export type Look = {
  theme: 'dark' | 'light'; motion: 'calm' | 'full' | 'off'; animals: boolean;
  accent: string; size: string; base: string; density: string; measure: string;
  glass: boolean; glassField: boolean; zoo: Array<string>; zooSize: string; zooCount: string; zooScene: string;
  sounds: string; provIcons: string; restore: boolean; systemTheme: boolean;
};

function atom<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
  const get = () => value;
  return { get, use: () => useSyncExternalStore(subscribe, get), set(next: T) {
    value = next;
    listeners.forEach(fn => fn());
  } };
}

const system = matchMedia('(prefers-color-scheme: dark)');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const defaults: Look = {
  theme: 'light', motion: reduced.matches ? 'calm' : 'full',
  animals: true, zoo: ['butterfly', 'moth', 'jelly', 'dragonfly', 'koi', 'crane'],
  zooSize: 'm', zooCount: 'some', zooScene: 'pond', accent: 'cobalt', base: 'paper', size: 'm', density: 'comfortable',
  measure: 'medium', glass: true, glassField: true, sounds: 'subtle', provIcons: 'colour',
  restore: true, systemTheme: false,
};

function readLook(): Look {
  const value = {...defaults};
  try {
    const saved:unknown = JSON.parse(localStorage.getItem('paper.look') || '{}');
    if (!saved || typeof saved!=='object' || Array.isArray(saved)){return value;}
    for (const [key,base] of Object.entries(defaults)) {
      const field:unknown = Object.getOwnPropertyDescriptor(saved,key)?.value;
      if (key === 'zoo') {
        if (Array.isArray(field)) {value.zoo = defaults.zoo.filter(animal => field.includes(animal));}
      } else if (typeof field === typeof base && (typeof field === 'boolean'
          || (typeof field === 'string' && /^[a-z-]{1,24}$/.test(field)))) {
        Object.assign(value, { [key]: field });
      }
    }
  } catch { /* Invalid appearance preferences are safe to replace on next change. */ }
  if (value.systemTheme) {value.theme = system.matches ? 'dark' : 'light';}
  return value;
}

// As in settings.js, Off is a separate choice rendered with the calm preset.
// Keep the preference when the OS temporarily requests reduced motion.
function effectiveLook(saved: Look) {
  const motion = saved.motion === 'full' && !reduced.matches ? 'full' as const : 'calm' as const;
  return {...saved, motionChoice: saved.motion, motion};
}

let preferences = readLook();
const appearance = atom(effectiveLook(preferences));
export const useLook = appearance.use;
export function notifyResult(error = false) {
  if (appearance.get().sounds === 'subtle') {chime(error);}
}
function applyLook(look: Look) {
  const { theme, accent, base, size, density, measure, provIcons: pi, glass, glassField, motion } = look;
  Object.assign(document.documentElement.dataset, {
    theme, accent, base, size, density, measure, pi, motion,
    glass: glass ? 'on' : 'off', glassField: glassField ? 'on' : 'off',
  });
}
function refreshLook() {
  const effective = effectiveLook(preferences);
  applyLook(effective);
  appearance.set(effective);
}
export function setLook(changes: Partial<Look>) {
  const next = { ...preferences, ...changes };
  if (changes.theme && changes.systemTheme === undefined) {next.systemTheme = false;}
  if (next.systemTheme) {next.theme = system.matches ? 'dark' : 'light';}
  preferences = next;
  refreshLook();
  if (next.sounds === 'off') {void silence();}
  try { localStorage.setItem('paper.look', JSON.stringify(next)); } catch { /* In-memory only. */ }
}
applyLook(appearance.get());
reduced.addEventListener('change', refreshLook);
system.addEventListener('change', () => { if (appearance.get().systemTheme) {setLook({ systemTheme: true });} });

const route = atom<Route>({s: 'chats', p: {}});
export const useRoute = route.use;
let entered = performance.now();
export function go(s: Section, params: Record<string, string | number | undefined> = {}) {
  const p: Record<string, string> = {};
  for (const [k,v] of Object.entries(params)) {if (v !== undefined) {p[k] = String(v);}}
  entered = performance.now();
  reader.set(null);
  route.set({ s, p });
}
export function navigationPainted() { mark('P04', performance.now() - entered); }

export type ReaderTarget = {kind: 'material' | 'wiki'; id: string; seg?: string; citations?: {
  rows: Array<KbCitation>; index: number; chatId?: string; answerId?: string;
}};
const reader = atom<ReaderTarget | null>(null);
export const useReader = reader.use;
export function openReader(kind: ReaderTarget['kind'], id: string, seg?: string | number, citations?: ReaderTarget['citations']) {
  reader.set({ kind, id, seg: seg === undefined ? undefined : String(seg), citations });
}
export const closeReader = () => reader.set(null);

const intake = atom<{ folderId?: string; files?: Array<File> } | null>(null);
export const useIntake = intake.use;
export function addMaterial(folderId?: string, files?: Array<File>) { intake.set({ folderId, files }); }
export const closeIntake = () => intake.set(null);

export type ToastAction = {label: string; icon?: string; onClick: () => void | Promise<void>};
const notice = atom<{ message: string; tone: 'info' | 'ok' | 'error'; action?: ToastAction } | null>(null);
export const useNotice = notice.use;
let expiry = 0;
export function clearToast() {
  clearTimeout(expiry);
  notice.set(null);
}
export function toast(message: string, tone: 'info' | 'ok' | 'error' = 'info', action?: ToastAction) {
  clearTimeout(expiry);
  if (tone === 'error') {notifyResult(true);}
  notice.set({message, tone, action});
  expiry = window.setTimeout(clearToast, action ? 8000 : tone === 'error' ? 5800 : 3200);
}
export function report(error: unknown) {
  toast(error instanceof Error ? error.message : typeof error === 'string' ? error : 'Couldn’t complete this action.', 'error');
}

export function formatDate(date: Date, options?: Intl.DateTimeFormatOptions): string {
  const pref = localStorage.getItem('paper.dateFormat') || 'en-GB';
  if (pref === 'iso') {return date.toLocaleDateString('sv-SE');}
  return date.toLocaleDateString(['en-US','ru','en-GB'].includes(pref) ? pref : 'en-GB', options);
}

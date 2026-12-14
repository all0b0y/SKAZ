import { useSyncExternalStore } from 'react';

type Review = { day: number; remembered: boolean };
export const dayOf = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
const key = (root: string) => 'skaz:reviews:' + root;
function get(root: string) {
  try { return localStorage.getItem(key(root)) ?? '[]'; } catch { return '[]'; }
}
function parse(value: string): Review[] {
  try {
    const data = JSON.parse(value);
    return Array.isArray(data) ? data.filter(v => Number.isInteger(v?.day) && typeof v.remembered === 'boolean') : [];
  } catch { return []; }
}
const event = 'skaz-reviewed';
function subscribe(fn: () => void) {
  window.addEventListener(event, fn);
  window.addEventListener('storage', fn);
  return () => { window.removeEventListener(event, fn); window.removeEventListener('storage',fn); };
}
export function useReviews(root: string) {
  return parse(useSyncExternalStore(subscribe, () => get(root)));
}
export function reviewed(root: string, remembered: boolean) {
  if (!root) {return;}
  const day = dayOf(new Date());
  const rows = parse(get(root)).filter(row => row.day > day-84);
  try {
    localStorage.setItem(key(root), JSON.stringify([...rows,{day,remembered}]));
    window.dispatchEvent(new Event(event));
  } catch { /* Local statistics are optional when storage is unavailable. */ }
}

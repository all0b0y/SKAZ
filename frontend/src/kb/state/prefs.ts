import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import { ACCENTS, BASES, DEFAULT_LOOK, DENSITIES, MOTIONS, SOUNDS } from './appearance';
import type { AccentPref, BasePref, DensityPref, MotionPref, SoundsPref } from './appearance';
import type { PageKind } from '../api/names';

/**
 * Renderer-only preferences of the new interface (no secrets, no content).
 * Persisted to localStorage under one key. Languages live here only until the backend has a
 * settings route for the new model (see report Q: /kb/settings).
 */
export type ThemePref = 'system' | 'light' | 'dark';
export type TextSize = 's' | 'm' | 'l';
export type Section = 'chats' | 'materials' | 'wiki' | 'explore' | 'study' | 'graph' | 'notifications';

export const SIDE_MIN = 200;
export const SIDE_MAX = 360;
export const SIDE_DEFAULT = 260;
export const RIGHT_MIN = 320;
export const RIGHT_MAX = 640;
export const RIGHT_DEFAULT = 400;
/** FX-4: the papers list of a search page while a paper is open — its divider keeps this width. */
export const EXPLORE_LIST_MIN = 260;
export const EXPLORE_LIST_MAX = 640;
export const EXPLORE_LIST_DEFAULT = 380;

/** The wiki side panel's kind sections, in their order (decision 27). */
export const WIKI_KINDS = ['concept', 'note', 'analysis', 'folder', 'deck', 'test'] as const satisfies ReadonlyArray<PageKind>;
export type WikiKind = (typeof WIKI_KINDS)[number];
/** Which kind sections of the wiki side panel are unfolded (decision 24 «Wiki»). */
export type WikiOpen = Readonly<Record<WikiKind, boolean>>;
/** Concepts open, the rest folded. */
export const WIKI_OPEN_DEFAULT: WikiOpen = { concept: true, note: true, analysis: true, folder: false, deck: false, test: false };

export const ANIMALS = ['Butterflies', 'Moths', 'Jellyfish', 'Dragonflies', 'Koi', 'Cranes'] as const;
export type Species = typeof ANIMALS[number];

export interface Prefs {
  glass:boolean;
  glassField:boolean;
  rows:'rect'|'card';
  providerIcons: 'colour'|'accent'|'ink';
  animals: boolean;
  species: Species | 'All' | Species[];
  animalSize: 'S' | 'M' | 'L' | 'XL';
  animalCount: 'Few' | 'Some' | 'Many';
  readerFont: 'serif' | 'sans';
  readerMeasure: 'narrow' | 'medium' | 'wide';
  readerView: 'book' | 'paper' | 'original';
  readerSize: number;
  readerZoom: number;
  theme: ThemePref;
  textSize: TextSize;
  chatTextSize: TextSize;
  section: Section;
  materialView: 'table' | 'cards';
  sideOpen: boolean;
  sideWidth: number;
  rightWidth: number;
  /** FX-4: the papers list's width on a search page while a paper is open. */
  exploreListWidth: number;
  onboardingDone: boolean;
  wikiOpen: WikiOpen;
  /** Appearance knobs (DESIGN-SYSTEM.md); mirrored onto <html> by KbApp's ThemeSync. */
  base: BasePref;
  accent: AccentPref;
  density: DensityPref;
  motion: MotionPref;
  sounds: SoundsPref;
}

export const PREFS_KEY = 'skaz.kb.prefs';

export const DEFAULT_PREFS: Prefs = {
  glass:true, glassField:true, rows:'rect', providerIcons:'colour', animals: true, species: 'All', animalSize: 'M', animalCount: 'Some',
  readerFont: 'serif', readerMeasure: 'medium', readerView: 'book', readerSize: 18, readerZoom: 100,
  theme: 'system',
  textSize: 'm',
  chatTextSize: 'm',
  section: 'chats',
  materialView: 'table',
  sideOpen: true,
  sideWidth: SIDE_DEFAULT,
  rightWidth: RIGHT_DEFAULT,
  exploreListWidth: EXPLORE_LIST_DEFAULT,
  onboardingDone: false,
  wikiOpen: WIKI_OPEN_DEFAULT,
  ...DEFAULT_LOOK,
  motion: 'full',
  sounds: 'off',
};

const clamp = (n: unknown, lo: number, hi: number, fallback: number): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback;

const oneOf = <T extends string>(v: unknown, all: ReadonlyArray<T>, fallback: T): T =>
  all.find((value) => value === v) ?? fallback;

/** Each kind's fold: a stored boolean, or its default (anything else is ignored). */
function readWikiOpen(v: unknown): WikiOpen {
  const open = { ...WIKI_OPEN_DEFAULT };
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const kind of WIKI_KINDS) {
      const value: unknown = Object.getOwnPropertyDescriptor(v, kind)?.value;
      if (typeof value === 'boolean') { open[kind] = value; }
    }
  }
  return open;
}

/** Read and validate stored prefs; anything unknown or out of range falls back to the default. */
export function readPrefs(storage: Pick<Storage, 'getItem'> | null): Prefs {
  let raw: unknown;
  try {
    const text = storage?.getItem(PREFS_KEY);
    if (text) {
      raw = JSON.parse(text);
    }
  } catch {
    raw = undefined;
  }
  const data = raw && typeof raw === 'object' ? raw : {};
  const sideOpen = 'sideOpen' in data ? data.sideOpen : undefined;
  return {
    glass:!('glass' in data)||data.glass!==false, glassField:!('glassField' in data)||data.glassField!==false,
    rows:'rows' in data && data.rows==='card'?'card':'rect',
    providerIcons:oneOf('providerIcons' in data?data.providerIcons:null,['colour','accent','ink'] as const,'colour'),
    animals: !('animals' in data) || data.animals !== false,
    species: 'species' in data && Array.isArray(data.species) && ANIMALS.some((name) => data.species instanceof Array && data.species.includes(name))
      ? ANIMALS.filter((name) => data.species instanceof Array && data.species.includes(name))
      : oneOf('species' in data ? data.species : null, ['All', ...ANIMALS] as const, 'All'),
    animalSize: oneOf('animalSize' in data ? data.animalSize : null, ['S', 'M', 'L', 'XL'] as const, 'M'),
    animalCount: oneOf('animalCount' in data ? data.animalCount : null, ['Few', 'Some', 'Many'] as const, 'Some'),
    theme: oneOf(('theme' in data ? data.theme : undefined), ['system', 'light', 'dark'] as const, DEFAULT_PREFS.theme),
    textSize: oneOf(('textSize' in data ? data.textSize : undefined), ['s', 'm', 'l'] as const, DEFAULT_PREFS.textSize),
    chatTextSize: oneOf(('chatTextSize' in data ? data.chatTextSize : undefined), ['s', 'm', 'l'] as const, DEFAULT_PREFS.chatTextSize),
    section: oneOf(('section' in data ? data.section : undefined), ['chats', 'materials', 'wiki', 'explore', 'study', 'graph', 'notifications'] as const, DEFAULT_PREFS.section),
    materialView: oneOf('materialView' in data ? data.materialView : undefined, ['table', 'cards'] as const, DEFAULT_PREFS.materialView),
    sideOpen: typeof sideOpen === 'boolean' ? sideOpen : DEFAULT_PREFS.sideOpen,
    readerFont: 'readerFont' in data && data.readerFont === 'sans' ? 'sans' : 'serif',
    readerMeasure: oneOf('readerMeasure' in data ? data.readerMeasure : null, ['narrow', 'medium', 'wide'] as const, 'medium'),
    readerView: oneOf('readerView' in data ? data.readerView : null, ['book', 'paper', 'original'] as const, 'book'),
    readerSize: clamp('readerSize' in data ? data.readerSize : null, 13, 30, 18),
    readerZoom: clamp('readerZoom' in data ? data.readerZoom : null, 50, 250, 100),
    sideWidth: clamp(('sideWidth' in data ? data.sideWidth : undefined), SIDE_MIN, SIDE_MAX, SIDE_DEFAULT),
    rightWidth: clamp(('rightWidth' in data ? data.rightWidth : undefined), RIGHT_MIN, RIGHT_MAX, RIGHT_DEFAULT),
    exploreListWidth: clamp(('exploreListWidth' in data ? data.exploreListWidth : undefined), EXPLORE_LIST_MIN, EXPLORE_LIST_MAX, EXPLORE_LIST_DEFAULT),
    onboardingDone: 'onboardingDone' in data && data.onboardingDone === true,
    wikiOpen: readWikiOpen(('wikiOpen' in data ? data.wikiOpen : undefined)),
    base: oneOf(('base' in data ? data.base : undefined), BASES.map((o) => o.value), DEFAULT_PREFS.base),
    accent: oneOf(('accent' in data ? data.accent : undefined), ACCENTS.map((o) => o.value), DEFAULT_PREFS.accent),
    density: oneOf(('density' in data ? data.density : undefined), DENSITIES.map((o) => o.value), DEFAULT_PREFS.density),
    motion: oneOf(('motion' in data ? data.motion : undefined), MOTIONS.map((o) => o.value), DEFAULT_PREFS.motion),
    sounds: oneOf(('sounds' in data ? data.sounds : undefined), SOUNDS.map((o) => o.value), DEFAULT_PREFS.sounds),
  };
}

export interface PrefsActions {
  set: (patch: Partial<Prefs>) => void;
  setSideWidth: (px: number) => void;
  setRightWidth: (px: number) => void;
  /** FX-4: the papers list's width on a search page, kept for the next one. */
  setExploreListWidth: (px: number) => void;
  setWikiOpen: (kind: WikiKind, open: boolean) => void;
}

export type PrefsStore = StoreApi<Prefs & PrefsActions>;

export function createPrefsStore(storage: Storage | null): PrefsStore {
  const store = createStore<Prefs & PrefsActions>()((set) => ({
    ...readPrefs(storage),
    set: (patch) => set(patch),
    setSideWidth: (px) => set({ sideWidth: clamp(px, SIDE_MIN, SIDE_MAX, SIDE_DEFAULT) }),
    setRightWidth: (px) => set({ rightWidth: clamp(px, RIGHT_MIN, RIGHT_MAX, RIGHT_DEFAULT) }),
    setExploreListWidth: (px) => set({ exploreListWidth: clamp(px, EXPLORE_LIST_MIN, EXPLORE_LIST_MAX, EXPLORE_LIST_DEFAULT) }),
    setWikiOpen: (kind, open) => set((s) => ({ wikiOpen: { ...s.wikiOpen, [kind]: open } })),
  }));
  store.subscribe((state) => {
    const data: Prefs = {
      glass:state.glass, glassField:state.glassField, rows:state.rows, providerIcons: state.providerIcons, animals: state.animals, species: state.species, animalSize: state.animalSize, animalCount: state.animalCount,
      readerFont: state.readerFont, readerMeasure: state.readerMeasure, readerView: state.readerView,
      readerSize: state.readerSize, readerZoom: state.readerZoom,
      materialView: state.materialView,
      theme: state.theme, textSize: state.textSize, chatTextSize: state.chatTextSize, section: state.section, sideOpen: state.sideOpen,
      sideWidth: state.sideWidth, rightWidth: state.rightWidth, exploreListWidth: state.exploreListWidth,
      onboardingDone: state.onboardingDone, wikiOpen: state.wikiOpen,
      base: state.base, accent: state.accent, density: state.density, motion: state.motion, sounds: state.sounds,
    };
    try { storage?.setItem(PREFS_KEY, JSON.stringify(data)); } catch { /* full or unavailable: keep in memory */ }
  });
  return store;
}

/**
 * Appearance knobs and presets (DESIGN-SYSTEM.md, decisions 4–6, 12–17, 32). A preset is a saved
 * combination of base, accent and density; it never touches theme, text size, motion or sounds —
 * motion is the user's own knob (decision 32: a preset that silently set «calm» stilled the main
 * screen). Pure: no React.
 */

export type BasePref = 'milk' | 'paper' | 'slate' | 'sand' | 'white';
export type AccentPref = 'cobalt' | 'ink' | 'clay' | 'petrol' | 'plum' | 'slate';
export type DensityPref = 'compact' | 'comfortable' | 'spacious';
export type MotionPref = 'full' | 'calm' | 'off';
export type SoundsPref = 'off' | 'subtle';

export const BASES: ReadonlyArray<{ value: BasePref; label: string }> = [
  {value:'paper',label:'Paper'}, {value:'milk',label:'Milk'}, {value:'sand',label:'Sepia'}, {value:'slate',label:'Slate'}, {value:'white',label:'White'},
];
export const ACCENTS: ReadonlyArray<{ value: AccentPref; label: string }> = [
  { value: 'cobalt', label: 'Cobalt' }, { value: 'ink', label: 'Ink' }, { value: 'clay', label: 'Clay' }, { value: 'petrol', label: 'Petrol' },
  { value: 'plum', label: 'Plum' },
];
export const DENSITIES: ReadonlyArray<{ value: DensityPref; label: string }> = [
  { value: 'compact', label: 'Compact' }, { value: 'comfortable', label: 'Comfortable' }, { value: 'spacious', label: 'Spacious' },
];
export const MOTIONS: ReadonlyArray<{ value: MotionPref; label: string }> = [
  { value: 'full', label: 'Full' }, { value: 'calm', label: 'Calm' }, { value: 'off', label: 'Off' },
];
export const SOUNDS: ReadonlyArray<{ value: SoundsPref; label: string }> = [
  { value: 'off', label: 'Off' }, { value: 'subtle', label: 'Subtle' },
];

export interface Look { base: BasePref; accent: AccentPref; density: DensityPref }

export type PresetId = 'skaz' | 'lecture' | 'focus' | 'slate';

interface LookPreset { id: PresetId; label: string; note: string; look: Look }

const DEFAULT_PRESET: LookPreset = { id: 'skaz', label: 'SKAZ', note: 'The default look', look: { base: 'paper', accent: 'cobalt', density: 'comfortable' } };

export const PRESETS: ReadonlyArray<LookPreset> = [
  DEFAULT_PRESET,
  { id: 'lecture', label: 'Lecture', note: 'Long reading, warm and roomy', look: { base: 'sand', accent: 'clay', density: 'spacious' } },
  { id: 'focus', label: 'Focus', note: 'Dense, highest contrast', look: { base: 'paper', accent: 'ink', density: 'compact' } },
  { id: 'slate', label: 'Slate', note: 'Cool and composed', look: { base: 'slate', accent: 'slate', density: 'comfortable' } },
];

export const DEFAULT_LOOK: Look = DEFAULT_PRESET.look;

/** The preset these knobs make, or 'custom' once any knob differs from every preset. */
export function presetOf(look: Look): PresetId | 'custom' {
  const hit = PRESETS.find((p) => p.look.base === look.base && p.look.accent === look.accent
    && p.look.density === look.density);
  return hit ? hit.id : 'custom';
}

export function presetLook(id: PresetId): Look {
  return { ...(PRESETS.find((p) => p.id === id) ?? DEFAULT_PRESET).look };
}

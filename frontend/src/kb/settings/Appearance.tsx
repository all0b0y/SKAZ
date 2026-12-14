import type { CSSProperties } from 'react';
const ACCENTS_SWATCHES = [['cobalt', 'Cobalt', '#2340d8'], ['ink', 'Ink', 'light-dark(#0a0a0a, #f2f2f2)'], ['clay', 'Clay', '#a8401c'], ['petrol', 'Petrol', '#0a6872'], ['plum', 'Plum', '#76308a']] as const;
const BASES_SWATCHES = [['paper', 'Paper', '#f7f5f0', '#1c1b19'], ['milk', 'Milk', '#fbfaf6', '#181816'], ['sand', 'Sepia', '#f3ecdf', '#1d1a15'], ['slate', 'Slate', '#f4f5f6', '#1a1c1f'], ['white', 'White', '#ffffff', '#141414']] as const;
import { Button, Segmented } from '../ui';
import { usePrefs, useServices } from '../state/context';
import { ACCENTS, BASES, DEFAULT_LOOK, DENSITIES, MOTIONS, PRESETS, SOUNDS, presetLook, presetOf } from '../state/appearance';
import type { AccentPref, BasePref, DensityPref, MotionPref, SoundsPref } from '../state/appearance';
import { DEFAULT_PREFS } from '../state/prefs';
import type { TextSize } from '../state/prefs';

/** Both swatches and presets use the app's live theme tokens. */

export function PresetGallery() {
  const { prefs } = useServices();
  const base = usePrefs((s) => s.base);
  const accent = usePrefs((s) => s.accent);
  const density = usePrefs((s) => s.density);
  const current = presetOf({ base, accent, density });
  const otherDefaults = usePrefs((s) => s.theme === DEFAULT_PREFS.theme && s.textSize === DEFAULT_PREFS.textSize
    && s.chatTextSize === DEFAULT_PREFS.chatTextSize
    && s.sounds === DEFAULT_PREFS.sounds && s.motion === DEFAULT_PREFS.motion);
  const isDefault = current === 'skaz' && otherDefaults;
  return (
    <section className="kb-sgroup kb-looks" aria-label="Presets">
      <div className="kb-looks__head">
        <h4 className="kb-sgroup__title">Presets</h4>
        <span className="kb-looks__current" data-testid="look-current">{current === 'custom' ? 'Custom' : PRESETS.find((p) => p.id === current)?.label}</span>
        <Button size="sm" variant="quiet" disabled={isDefault}
          onClick={() => prefs.getState().set({ ...DEFAULT_LOOK, theme: DEFAULT_PREFS.theme, textSize: DEFAULT_PREFS.textSize,
            chatTextSize: DEFAULT_PREFS.chatTextSize, motion: DEFAULT_PREFS.motion, sounds: DEFAULT_PREFS.sounds })}>
          Reset to default
        </Button>
      </div>
      <div className="kb-looks__grid">
        {PRESETS.map((p) => (
          <button key={p.id} type="button" className="kb-look" aria-pressed={current === p.id} data-look={p.id}
            onClick={() => prefs.getState().set(presetLook(p.id))}>
            <span className="kb-look__art" data-kb-scope="" data-base={p.look.base} data-accent={p.look.accent} aria-hidden="true">
              <i className="kb-look__rail" />
              <i className="kb-look__side"><b /><b className="is-on" /><b /></i>
              <i className="kb-look__pane"><b /><b className="is-short" /><i className="kb-look__btn" /></i>
            </span>
            <span className="kb-look__name">{p.label}</span>
            <span className="kb-look__note">{p.note}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

export function BaseRow() {
  const { prefs } = useServices();
  const value = usePrefs((s) => s.base);
  return <Segmented<BasePref> label="Base" size="sm" value={value} onChange={(v) => prefs.getState().set({ base: v })} options={BASES.map((base,i) => ({
    value: base.value, name: base.label, label: <>
      <span className="set-sw__c" style={{'--a':BASES_SWATCHES[i]?.[2],'--b':BASES_SWATCHES[i]?.[3]} as CSSProperties} data-kb-scope="" data-base={base.value} aria-hidden="true" />
      <small>{base.label}</small>
    </>,
  }))} />;
}

export function TextSizeRow({ field, label }: { field: 'textSize' | 'chatTextSize'; label: string }) {
  const { prefs } = useServices();
  const value = usePrefs((s) => s[field]);
  return <Segmented<TextSize> label={label} value={value} size="sm" onChange={(v) => prefs.getState().set({ [field]: v })}
    options={[{ value: 's', label: 'Small' }, { value: 'm', label: 'Medium' }, { value: 'l', label: 'Large' }]} />;
}

export function AccentRow() {
  const { prefs } = useServices();
  const value = usePrefs((s) => s.accent);
  return (
    <Segmented<AccentPref> label="Accent" size="sm" value={value} onChange={(v) => prefs.getState().set({ accent: v })}
      options={ACCENTS.map((a,i) => ({
        value: a.value, name: a.label,
        label: <>
          <span className="set-sw__c" style={{'--c':ACCENTS_SWATCHES[i]?.[2]} as CSSProperties} data-kb-scope="" data-accent={a.value} aria-hidden="true" />
          <small>{a.label}</small>
        </>,
      }))} />
  );
}

export function DensityRow() {
  const { prefs } = useServices();
  const value = usePrefs((s) => s.density);
  return <Segmented<DensityPref> label="Density" size="sm" value={value} onChange={(v) => prefs.getState().set({ density: v })} options={DENSITIES} />;
}

export function MotionRow() {
  const { prefs } = useServices();
  const value = usePrefs((s) => s.motion);
  return <Segmented<MotionPref> label="Motion" size="sm" value={value} onChange={(v) => prefs.getState().set({ motion: v })} options={MOTIONS} />;
}

export function SoundsRow() {
  const { prefs } = useServices();
  const value = usePrefs((s) => s.sounds);
  return <Segmented<SoundsPref> label="Sounds" size="sm" value={value} onChange={(v) => prefs.getState().set({ sounds: v })} options={SOUNDS} />;
}

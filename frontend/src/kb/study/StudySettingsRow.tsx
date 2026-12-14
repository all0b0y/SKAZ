import { useEffect, useState } from 'react';
import { errorText } from '../api/client';
import { PaperIcon } from '../paper/Icon';
import { useServices } from '../state/context';
import { studyApi } from './api';

/** Settings → Wiki → Study (S8, Q14): how many new cards each folder brings into reviews per day. */
export function NewCardsRow({ label }: { label: string }) {
  const { client } = useServices();
  const [value, setValue] = useState<string>('');
  const [saved, setSaved] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    studyApi.settings(client).then((s) => { if (live) { setSaved(s.new_per_day); setValue(String(s.new_per_day)); } },
      (error_: unknown) => { if (live) { setError(errorText(error_)); } });
    return () => { live = false; };
  }, [client]);
  const save = async (value: string) => {
    if (saving) { return; }
    const n = Number(value);
    if (!/^\d{1,4}$/.test(value.trim()) || !Number.isInteger(n)) {
      setError('A whole number from 0 to 9999.');
      return;
    }
    if (n === saved) { setError(null); return; }
    setSaving(true);
    try {
      const s = await studyApi.setSettings(client, n);
      setSaved(s.new_per_day);
      setValue(String(s.new_per_day));
      setError(null);
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setSaving(false);
    }
  };
  const step = (delta: number) => {
    if (saved === null) { return; }
    const current = /^\d{1,4}$/.test(value) ? Number(value) : saved;
    const next = String(Math.max(0, Math.min(9999, current + delta)));
    setValue(next);
    void save(next);
  };
  return (
    <>
      <div className="set-step">
        <button type="button" aria-label="Fewer" disabled={saved === null || saving || value === '0'}
          onMouseDown={(e) => e.preventDefault()} onClick={() => step(-5)}><PaperIcon name="minus"/></button>
        <span className="tnum"><input aria-invalid={!!error} type="number" inputMode="numeric" min={0} max={9999} aria-label={label}
          value={value} readOnly={saving} disabled={saved === null && !error} onChange={(e) => setValue(e.target.value)}
          onBlur={() => void save(value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void save(value); } }} /></span>
        <button type="button" aria-label="More" disabled={saved === null || saving || value === '9999'}
          onMouseDown={(e) => e.preventDefault()} onClick={() => step(5)}><PaperIcon name="plus"/></button>
      </div>
      {error && <span className="kb-inline-error" role="alert">{error}</span>}
    </>
  );
}

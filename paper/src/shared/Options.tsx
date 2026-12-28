/** One of a few, all of them in sight. */
export function Options<T extends string>({ label, items, value, choose, disabled }: {
  label: string; items: ReadonlyArray<readonly [T, string]>; value: T; choose: (value: T) => void; disabled?: boolean;
}) {
  return <div className="seg" role="group" aria-label={label}>{items.map(([id, name]) => <button type="button" key={id} data-v={id} aria-pressed={value === id} disabled={disabled}
    onClick={() => { if (value !== id) {choose(id);} }}>{name}</button>)}</div>;
}

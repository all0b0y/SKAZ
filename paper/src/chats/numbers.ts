/** Compare quantities only within a common unit. Leave mixed text to the collator. */
export function quantities(values: ReadonlyArray<string | number | null>) {
  let unit: string | undefined
  const numbers: Array<number> = []
  for (const value of values) {
    if (value === null) {numbers.push(0); continue}
    const parts = typeof value === 'string'
      ? /^([+-]?(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d+)?)\s*([^\d\s].*)?$/u.exec(value.trim())
      : undefined
    const n = typeof value === 'number' ? value : Number(parts?.[1]?.replaceAll(/\s/gu, '').replace(',', '.'))
    const suffix = parts?.[2] ?? ''
    if (!Number.isFinite(n) || (unit !== undefined && suffix !== unit)) {return undefined}
    unit = suffix
    numbers.push(n)
  }
  return numbers
}

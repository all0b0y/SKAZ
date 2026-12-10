export type CapabilityValue = string | number | boolean | null | CapabilityObject | ReadonlyArray<CapabilityValue>;

export interface CapabilityObject {
  [key: string]: CapabilityValue | undefined;
}

function isObject(value: unknown): value is CapabilityObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function record(value: unknown): CapabilityObject | null {
  return isObject(value) ? value : null;
}

export function text(value: unknown, max = 4096): string | null {
  return typeof value === 'string' && value.trim() && value.length <= max ? value : null;
}

export function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function keys(value: CapabilityObject, allowed: ReadonlyArray<string>): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

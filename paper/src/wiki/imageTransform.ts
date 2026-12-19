import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { KbClipRect } from '../types';

export type QuarterTurn = 0 | 90 | 180 | 270;
export type ImageTransform = {
  readonly rotate: QuarterTurn;
  readonly flipX: boolean;
  readonly flipY: boolean;
};

type StoredEntry = { r: QuarterTurn; x?: 1; y?: 1 };

export const DEFAULT_IMAGE_TRANSFORM: ImageTransform = Object.freeze({
  rotate: 0,
  flipX: false,
  flipY: false,
});

export const IMAGE_TRANSFORMS_STORAGE_KEY = 'paper.imageTransforms';
const MAX_ENTRIES = 500;

export const figureTransformKey = (materialId: string, figureId: string) =>
  `${materialId}:figure:${figureId}`;
export const pageTransformKey = (materialId: string, page: number) =>
  `${materialId}:page:${page}`;
export const photoTransformKey = (materialId: string) => `${materialId}:photo`;
export const slideTransformKey = (materialId: string, slideNumber: number) =>
  `${materialId}:slide:${slideNumber}`;

export function isDefaultTransform(t?: ImageTransform): boolean {
  return !t || (t.rotate === 0 && !t.flipX && !t.flipY);
}

export function normalizeTransform(t: ImageTransform): ImageTransform {
  // Rotating 180° combined with both horizontal and vertical flips is identical to the original image.
  if (t.rotate === 180 && t.flipX && t.flipY) {
    return DEFAULT_IMAGE_TRANSFORM;
  }
  if (isDefaultTransform(t)) {
    return DEFAULT_IMAGE_TRANSFORM;
  }
  return t;
}

export function describeTransform(t: ImageTransform): string {
  const parts: Array<string> = [];
  if (t.rotate !== 0) {
    parts.push(`${t.rotate}°`);
  }
  if (t.flipX) {
    parts.push('flipped H');
  }
  if (t.flipY) {
    parts.push('flipped V');
  }
  return parts.join(' · ');
}

function normalizeQuarter(value: unknown): QuarterTurn | undefined {
  if (value === 0 || value === 90 || value === 180 || value === 270) {
    return value;
  }
  return undefined;
}

export function rotateTransform(t: ImageTransform, delta: 90 | -90): ImageTransform {
  // With an odd number of flips (det = -1), reverse the angle delta so rotation matches screen direction.
  const step = t.flipX === t.flipY ? delta : -delta;
  const rotate = (((t.rotate + step) % 360) + 360) % 360 as QuarterTurn;
  return normalizeTransform({ rotate, flipX: t.flipX, flipY: t.flipY });
}

export function flipTransformX(t: ImageTransform): ImageTransform {
  return normalizeTransform({ rotate: t.rotate, flipX: !t.flipX, flipY: t.flipY });
}

export function flipTransformY(t: ImageTransform): ImageTransform {
  return normalizeTransform({ rotate: t.rotate, flipX: t.flipX, flipY: !t.flipY });
}

export function cssImageTransform(t?: ImageTransform): string | undefined {
  if (isDefaultTransform(t) || !t) {
    return undefined;
  }
  const parts: Array<string> = [];
  if (t.flipX || t.flipY) {
    parts.push(`scale(${t.flipX ? -1 : 1}, ${t.flipY ? -1 : 1})`);
  }
  if (t.rotate !== 0) {
    parts.push(`rotate(${t.rotate}deg)`);
  }
  return parts.join(' ');
}

export function svgCropTransform(
  width: number,
  height: number,
  rect: KbClipRect,
  t?: ImageTransform,
): {
  transformed: boolean;
  viewBox: string;
  width: number;
  height: number;
  crop: { x: number; y: number; w: number; h: number };
  groupTransform: string | undefined;
} {
  const rx = rect.x * width;
  const ry = rect.y * height;
  const rw = rect.w * width;
  const rh = rect.h * height;
  const crop = { x: rx, y: ry, w: rw, h: rh };
  const norm = t ? normalizeTransform(t) : DEFAULT_IMAGE_TRANSFORM;
  if (isDefaultTransform(norm)) {
    return {
      transformed: false,
      viewBox: `${rx} ${ry} ${rw} ${rh}`,
      width: rw,
      height: rh,
      crop,
      groupTransform: undefined,
    };
  }
  const turned = norm.rotate === 90 || norm.rotate === 270;
  const vw = turned ? rh : rw;
  const vh = turned ? rw : rh;
  const cx = rx + rw / 2;
  const cy = ry + rh / 2;
  const sx = norm.flipX ? -1 : 1;
  const sy = norm.flipY ? -1 : 1;
  return {
    transformed: true,
    viewBox: `0 0 ${vw} ${vh}`,
    width: vw,
    height: vh,
    crop,
    groupTransform: `translate(${vw / 2} ${vh / 2}) scale(${sx} ${sy}) rotate(${norm.rotate}) translate(${-cx} ${-cy})`,
  };
}

export function transformRect(rect: KbClipRect, t?: ImageTransform): KbClipRect {
  if (isDefaultTransform(t) || !t) {
    return rect;
  }
  let { x, y, w, h } = rect;
  switch (t.rotate) {
    case 90: {
      const nx = 1 - y - h;
      const ny = x;
      const nw = h;
      const nh = w;
      x = nx; y = ny; w = nw; h = nh;
      break;
    }
    case 180:
      x = 1 - x - w;
      y = 1 - y - h;
      break;
    case 270: {
      const nx = y;
      const ny = 1 - x - w;
      const nw = h;
      const nh = w;
      x = nx; y = ny; w = nw; h = nh;
      break;
    }
    case 0:
      break;
  }
  if (t.flipX) {
    x = 1 - x - w;
  }
  if (t.flipY) {
    y = 1 - y - h;
  }
  return { x, y, w, h };
}

export function untransformPoint(x: number, y: number, t?: ImageTransform): [number, number] {
  if (isDefaultTransform(t) || !t) {
    return [x, y];
  }
  const fx = t.flipX ? 1 - x : x;
  const fy = t.flipY ? 1 - y : y;
  switch (t.rotate) {
    case 90:
      return [fy, 1 - fx];
    case 180:
      return [1 - fx, 1 - fy];
    case 270:
      return [1 - fy, fx];
    case 0:
      return [fx, fy];
  }
}

const listeners = new Set<() => void>();
let cache = new Map<string, ImageTransform>();
let lastRaw: string | null | undefined = undefined;
let storageBound = false;

function readRaw(): string | null {
  try {
    return typeof localStorage === 'undefined'
      ? null
      : localStorage.getItem(IMAGE_TRANSFORMS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function hydrate(raw: string | null): Map<string, ImageTransform> {
  const next = new Map<string, ImageTransform>();
  if (!raw) {
    return next;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return next;
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        continue;
      }
      const entry = value as Record<string, unknown>;
      const rotate = normalizeQuarter(entry.r);
      if (rotate === undefined) {
        continue;
      }
      const flipX = entry.x === 1 || entry.x === true;
      const flipY = entry.y === 1 || entry.y === true;
      const item = normalizeTransform({ rotate, flipX, flipY });
      if (!isDefaultTransform(item)) {
        next.set(key, Object.freeze(item));
      }
    }
  } catch {
    return new Map<string, ImageTransform>();
  }
  return next;
}

function ensureSynced(): void {
  const raw = readRaw();
  if (raw !== lastRaw) {
    lastRaw = raw;
    cache = hydrate(raw);
  }
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function bindStorageListener(): void {
  if (storageBound || typeof window === 'undefined') {
    return;
  }
  storageBound = true;
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === IMAGE_TRANSFORMS_STORAGE_KEY) {
      lastRaw = undefined;
      ensureSynced();
      emit();
    }
  });
}

function persist(): void {
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) {
      break;
    }
    cache.delete(oldest.value);
  }
  const obj: Record<string, StoredEntry> = {};
  for (const [key, value] of cache.entries()) {
    const entry: StoredEntry = { r: value.rotate };
    if (value.flipX) {
      entry.x = 1;
    }
    if (value.flipY) {
      entry.y = 1;
    }
    obj[key] = entry;
  }
  const serialized = cache.size ? JSON.stringify(obj) : null;
  lastRaw = serialized;
  try {
    if (typeof localStorage !== 'undefined') {
      if (serialized === null) {
        localStorage.removeItem(IMAGE_TRANSFORMS_STORAGE_KEY);
      } else {
        localStorage.setItem(IMAGE_TRANSFORMS_STORAGE_KEY, serialized);
      }
    }
  } catch {
    // Keep the in-memory transform when storage is unavailable or full.
  }
}

export function getImageTransform(key: string): ImageTransform {
  ensureSynced();
  return cache.get(key) ?? DEFAULT_IMAGE_TRANSFORM;
}

export function setImageTransform(key: string, next: ImageTransform): void {
  ensureSynced();
  const normalized = normalizeTransform(next);
  const prev = cache.get(key) ?? DEFAULT_IMAGE_TRANSFORM;
  if (
    prev.rotate === normalized.rotate &&
    prev.flipX === normalized.flipX &&
    prev.flipY === normalized.flipY
  ) {
    return;
  }
  // Delete before re-inserting so insertion order reflects recency for eviction.
  cache.delete(key);
  if (!isDefaultTransform(normalized)) {
    cache.set(key, Object.freeze({
      rotate: normalized.rotate,
      flipX: normalized.flipX,
      flipY: normalized.flipY,
    }));
  }
  persist();
  emit();
}

function subscribe(listener: () => void): () => void {
  bindStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useImageTransform(key?: string) {
  const getSnapshot = useCallback(
    () => (key ? getImageTransform(key) : DEFAULT_IMAGE_TRANSFORM),
    [key],
  );
  const transform = useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_IMAGE_TRANSFORM);

  const rotateLeft = useCallback(() => {
    if (!key) {
      return;
    }
    setImageTransform(key, rotateTransform(getImageTransform(key), -90));
  }, [key]);

  const rotateRight = useCallback(() => {
    if (!key) {
      return;
    }
    setImageTransform(key, rotateTransform(getImageTransform(key), 90));
  }, [key]);

  const flipX = useCallback(() => {
    if (!key) {
      return;
    }
    setImageTransform(key, flipTransformX(getImageTransform(key)));
  }, [key]);

  const flipY = useCallback(() => {
    if (!key) {
      return;
    }
    setImageTransform(key, flipTransformY(getImageTransform(key)));
  }, [key]);

  const reset = useCallback(() => {
    if (!key) {
      return;
    }
    setImageTransform(key, DEFAULT_IMAGE_TRANSFORM);
  }, [key]);

  const isTransformed = !isDefaultTransform(transform);
  return useMemo(
    () => ({ transform, isTransformed, rotateLeft, rotateRight, flipX, flipY, reset }),
    [transform, isTransformed, rotateLeft, rotateRight, flipX, flipY, reset],
  );
}

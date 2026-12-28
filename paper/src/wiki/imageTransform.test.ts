import { beforeEach, describe, expect, it } from 'vitest';
import {
  cssImageTransform,
  DEFAULT_IMAGE_TRANSFORM,
  describeTransform,
  flipTransformX,
  flipTransformY,
  getImageTransform,
  IMAGE_TRANSFORMS_STORAGE_KEY,
  isDefaultTransform,
  normalizeTransform,
  rotateTransform,
  setImageTransform,
  svgCropTransform,
  transformRect,
  untransformPoint,
} from './imageTransform';
import type { ImageTransform, QuarterTurn } from './imageTransform';

beforeEach(() => {
  localStorage.clear();
});

describe('pure orientation transforms', () => {
  it('rotates in expected screen direction with and without flips', () => {
    let t: ImageTransform = DEFAULT_IMAGE_TRANSFORM;
    t = rotateTransform(t, 90);
    expect(t).toEqual({ rotate: 90, flipX: false, flipY: false });
    t = rotateTransform(t, 90);
    t = rotateTransform(t, 90);
    t = rotateTransform(t, 90);
    expect(isDefaultTransform(t)).toBe(true);

    // With one flip (det = -1), clockwise screen rotation decrements angle.
    const flipped = flipTransformX(DEFAULT_IMAGE_TRANSFORM);
    expect(rotateTransform(flipped, 90)).toEqual({ rotate: 270, flipX: true, flipY: false });
    expect(rotateTransform(flipped, -90)).toEqual({ rotate: 90, flipX: true, flipY: false });

    // With both flips (det = +1), clockwise screen rotation increments angle again.
    const both = flipTransformY(flipped);
    expect(rotateTransform(both, 90)).toEqual({ rotate: 90, flipX: true, flipY: true });
  });

  it('builds CSS transform string only when non-default', () => {
    expect(cssImageTransform(DEFAULT_IMAGE_TRANSFORM)).toBeUndefined();
    expect(cssImageTransform({ rotate: 90, flipX: false, flipY: false })).toBe('rotate(90deg)');
    expect(cssImageTransform({ rotate: 0, flipX: true, flipY: false })).toBe('scale(-1, 1)');
    expect(cssImageTransform({ rotate: 270, flipX: true, flipY: true })).toBe('scale(-1, -1) rotate(270deg)');
  });

  it('swaps viewBox dimensions on 90° and 270° crops and preserves clip rect', () => {
    const rect = { x: 0.1, y: 0.2, w: 0.5, h: 0.25 };
    const plain = svgCropTransform(400, 200, rect, DEFAULT_IMAGE_TRANSFORM);
    expect(plain.transformed).toBe(false);
    expect(plain.viewBox).toBe('40 40 200 50');
    expect(plain.groupTransform).toBeUndefined();

    const turned = svgCropTransform(400, 200, rect, { rotate: 90, flipX: true, flipY: false });
    expect(turned.transformed).toBe(true);
    expect(turned.viewBox).toBe('0 0 50 200');
    expect(turned.width).toBe(50);
    expect(turned.height).toBe(200);
    expect(turned.crop).toEqual({ x: 40, y: 40, w: 200, h: 50 });
    expect(turned.groupTransform).toBe('translate(25 100) scale(-1 1) rotate(90) translate(-140 -65)');
  });

  it('normalizes flipX + flipY + rotate(180) to identity and describes active transforms', () => {
    const redundant: ImageTransform = { rotate: 180, flipX: true, flipY: true };
    expect(normalizeTransform(redundant)).toBe(DEFAULT_IMAGE_TRANSFORM);

    const step1 = flipTransformX(DEFAULT_IMAGE_TRANSFORM);
    const step2 = flipTransformY(step1);
    const step3 = rotateTransform(rotateTransform(step2, 90), 90);
    expect(step3).toBe(DEFAULT_IMAGE_TRANSFORM);

    setImageTransform('doc:photo', { rotate: 90, flipX: true, flipY: false });
    expect(describeTransform(getImageTransform('doc:photo'))).toBe('90° · flipped H');
    setImageTransform('doc:photo', redundant);
    expect(getImageTransform('doc:photo')).toBe(DEFAULT_IMAGE_TRANSFORM);
    expect(localStorage.getItem(IMAGE_TRANSFORMS_STORAGE_KEY)).toBeNull();
  });

  it('keeps transformRect and untransformPoint consistent across all 8 symmetries', () => {
    const rect = { x: 0.15, y: 0.25, w: 0.3, h: 0.2 };
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    const angles: Array<QuarterTurn> = [0, 90, 180, 270];
    for (const rotate of angles) {
      for (const flipX of [false, true]) {
        for (const flipY of [false, true]) {
          const t: ImageTransform = { rotate, flipX, flipY };
          const out = transformRect(rect, t);
          const [backX, backY] = untransformPoint(out.x + out.w / 2, out.y + out.h / 2, t);
          expect(backX).toBeCloseTo(cx, 8);
          expect(backY).toBeCloseTo(cy, 8);
        }
      }
    }
  });
});

describe('persistence store', () => {
  it('persists non-default entries, removes defaults, and survives corrupt JSON', () => {
    setImageTransform('doc:figure:fig-1', { rotate: 90, flipX: true, flipY: false });
    expect(getImageTransform('doc:figure:fig-1')).toEqual({ rotate: 90, flipX: true, flipY: false });
    expect(JSON.parse(localStorage.getItem(IMAGE_TRANSFORMS_STORAGE_KEY) || '{}')).toEqual({
      'doc:figure:fig-1': { r: 90, x: 1 },
    });

    setImageTransform('doc:figure:fig-1', DEFAULT_IMAGE_TRANSFORM);
    expect(localStorage.getItem(IMAGE_TRANSFORMS_STORAGE_KEY)).toBeNull();

    localStorage.setItem(IMAGE_TRANSFORMS_STORAGE_KEY, '{not-json');
    expect(getImageTransform('doc:figure:fig-1')).toEqual(DEFAULT_IMAGE_TRANSFORM);

    localStorage.setItem(
      IMAGE_TRANSFORMS_STORAGE_KEY,
      JSON.stringify({ badAngle: { r: 45 }, valid: { r: 180, y: 1 } }),
    );
    expect(getImageTransform('badAngle')).toEqual(DEFAULT_IMAGE_TRANSFORM);
    expect(getImageTransform('valid')).toEqual({ rotate: 180, flipX: false, flipY: true });
  });

  it('caps stored entries at 500 evicting the oldest entries', () => {
    for (let i = 0; i < 510; i++) {
      setImageTransform(`m:figure:${i}`, { rotate: 90, flipX: false, flipY: false });
    }
    const stored: unknown = JSON.parse(localStorage.getItem(IMAGE_TRANSFORMS_STORAGE_KEY) || '{}');
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new Error('Expected a stored orientation map');
    }
    expect(Object.keys(stored)).toHaveLength(500);
    expect(stored).not.toHaveProperty('m:figure:0');
    expect(stored).not.toHaveProperty('m:figure:9');
    expect(stored).toHaveProperty('m:figure:10', { r: 90 });
    expect(stored).toHaveProperty('m:figure:509', { r: 90 });
  });
});

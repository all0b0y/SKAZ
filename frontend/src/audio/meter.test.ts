import { describe, it, expect } from 'vitest';
import { FLOOR_DBFS, SignalMeter, linearToDbfs } from './meter';

// Controllable clock: the meter must key its window/throttle/hold timers off
// injected time, not real wall-clock, so tests are deterministic.
function fakeClock(startMs = 0) {
  let now = startMs;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

describe('linearToDbfs', () => {
  it('maps full scale to 0 dBFS and clamps silence at the floor, without amplifying', () => {
    expect(linearToDbfs(1)).toBeCloseTo(0, 5);
    expect(linearToDbfs(0.5)).toBeCloseTo(-6.0206, 3);
    expect(linearToDbfs(0)).toBe(FLOOR_DBFS);
    expect(linearToDbfs(-1)).toBe(FLOOR_DBFS);
  });
});

describe('SignalMeter — throttled ~10Hz emission independent of frame size', () => {
  it('emits on the first sample, then withholds until ~100ms have passed', () => {
    const clock = fakeClock();
    const meter = new SignalMeter(clock.now);
    expect(meter.push(0.1, 0.1, 10, 1000)).not.toBeNull();

    clock.advance(20);
    expect(meter.push(0.1, 0.1, 10, 1000)).toBeNull(); // still inside the throttle window

    clock.advance(50);
    expect(meter.push(0.1, 0.1, 10, 1000)).toBeNull(); // 70ms total, still under 100ms

    clock.advance(40);
    expect(meter.push(0.1, 0.1, 10, 1000)).not.toBeNull(); // 110ms total, throttle allows a new emission
  });

  it('does not depend on how many frames land inside the window', () => {
    const clock = fakeClock();
    const manyTinyFrames = new SignalMeter(clock.now);
    for (let i = 0; i < 50; i += 1) {
      manyTinyFrames.push(0.2, 0.2, 1, 1000);
      clock.advance(1);
    }
    const fromManyFrames = manyTinyFrames.peekSnapshot();

    const clock2 = fakeClock();
    const fewFrames = new SignalMeter(clock2.now);
    fewFrames.push(0.2, 0.2, 25, 1000);
    clock2.advance(25);
    fewFrames.push(0.2, 0.2, 25, 1000);
    const fromFewFrames = fewFrames.peekSnapshot();

    expect(fromManyFrames.dbfs).toBeCloseTo(fromFewFrames.dbfs, 1);
  });

  it('weights RMS energy by sample count when frame sizes differ', () => {
    const meter = new SignalMeter(() => 0);
    for (const [level, samples] of [[1, 1], [0, 3]] as const) {
      meter.push(level, level, samples, 1000);
    }

    expect(meter.peekSnapshot().dbfs).toBeCloseTo(linearToDbfs(0.5), 5);
  });

  it('bounds buffered frames even when wall time does not advance', () => {
    const meter = new SignalMeter(() => 0);
    for (let i = 0; i < 10_000; i += 1) {
      meter.push(0.1, 0.1, 1, 48_000);
    }

    expect(meter.bufferedFrameCount()).toBeLessThanOrEqual(2048);
  });
});

describe('SignalMeter — peak clipping', () => {
  it('flags real full-scale peaks and holds the flag briefly, then clears', () => {
    const clock = fakeClock();
    const meter = new SignalMeter(clock.now);
    meter.push(0.1, 0.1, 10, 1000);
    expect(meter.peekSnapshot().clipping).toBe(false);

    meter.push(0.2, 0.99, 10, 1000); // a genuine near-full-scale peak sample
    expect(meter.peekSnapshot().clipping).toBe(true);

    clock.advance(1000);
    meter.push(0.1, 0.1, 1000, 1000);
    expect(meter.peekSnapshot().clipping).toBe(true); // still within the hold window

    clock.advance(600);
    meter.push(0.1, 0.1, 600, 1000); // 1600ms of audio since the clip, past the hold window
    expect(meter.peekSnapshot().clipping).toBe(false);
  });

  it('does not advance the clipping hold during a wall-clock delivery stall', () => {
    const clock = fakeClock();
    const meter = new SignalMeter(clock.now);
    meter.push(0.2, 0.99, 10, 1000);
    clock.advance(10_000);

    expect(meter.peekSnapshot().clipping).toBe(true);
  });

  it('never reports clipping for ordinary loud-but-unclipped audio', () => {
    const clock = fakeClock();
    const meter = new SignalMeter(clock.now);
    meter.push(0.6, 0.85, 10, 1000);
    expect(meter.peekSnapshot().clipping).toBe(false);
  });
});

describe('SignalMeter — reset on lifecycle transitions', () => {
  it('clears the window on reset', () => {
    const clock = fakeClock();
    const meter = new SignalMeter(clock.now);
    meter.push(0.9, 0.9, 10, 1000);
    clock.advance(50);
    expect(meter.reset().dbfs).toBe(FLOOR_DBFS);
  });

  it('clears a recent clip flag on reset so lifecycle state cannot stay stale', () => {
    const clock = fakeClock();
    const meter = new SignalMeter(clock.now);
    meter.push(0.9, 0.99, 10, 1000); // clip right before pausing
    clock.advance(50);

    expect(meter.reset().clipping).toBe(false);
  });
});

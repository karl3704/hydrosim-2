import { describe, expect, it } from 'vitest';
import { type TelemetrySnapshot } from '../../src/core/engine/multiRateScheduler';
import {
  chordDeviation,
  compactHydrographSamples,
  computeDischargeScales,
  isTailRedundant,
} from '../../src/ui/charts/hydrographDecimation';
import { createHydrographBuffer, recordHydrographTelemetry } from '../../src/ui/charts/hydrographSeries';
import { type HydrographSample } from '../../src/ui/charts/hydrographTypes';

function makeTelemetry(t: number, rain: number, gauges: ReadonlyArray<{ id: string; q: number }>): TelemetrySnapshot {
  return {
    simTimeSec: t,
    dtSweSec: 0.2,
    stepMs: 1,
    rainMmPerHr: rain,
    totalOutflowM3s: 0,
    gauges: gauges.map((g) => ({ id: g.id, dischargeM3s: g.q, maxDepthM: g.q * 0.1 })),
    massBalance: {
      initialStorageM3: 1, currentStorageM3: 1, cumRainM3: 0, cumInflowM3: 0, cumOutflowM3: 0, cumEtM3: 0, cumDrainageM3: 0, relativeError: 0,
    },
  };
}

function sample(t: number, q: number, rain = 0): HydrographSample {
  return { simTimeSec: t, rainMmPerHr: rain, gauges: { g: { dischargeM3s: q, maxDepthM: 0 } } };
}

/** Alpine-style step response (dry until 130 s, short dip) plus a second gauge rising monotonically. */
function stepDipQ(t: number): number {
  if (t < 130) return 0;
  if (t < 160) return 0.45;
  if (t < 200) return 0.45 - (t - 160) * 0.001;
  return 0.41 + (t - 200) * 0.0013;
}

function interpolatedQ(samples: readonly HydrographSample[], id: string, t: number): number {
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (t >= a.simTimeSec && t <= b.simTimeSec) {
      const qa = a.gauges[id]?.dischargeM3s ?? 0;
      const qb = b.gauges[id]?.dischargeM3s ?? 0;
      const span = b.simTimeSec - a.simTimeSec;
      return span > 0 ? qa + ((t - a.simTimeSec) / span) * (qb - qa) : qb;
    }
  }
  return samples[samples.length - 1]?.gauges[id]?.dischargeM3s ?? 0;
}

describe('Shape-preserving hydrograph decimation (Review #6 P1)', () => {
  it('keeps the last dry sample before a sudden rise instead of drawing a fake ramp', () => {
    let buf = createHydrographBuffer();
    for (let t = 0; t <= 900; t += 0.5) {
      buf = recordHydrographTelemetry(buf, makeTelemetry(t, 22, [{ id: 'a', q: stepDipQ(t) }, { id: 'b', q: t < 330 ? 0 : (t - 330) * 0.003 }]));
    }
    expect(buf.samples.length).toBeLessThanOrEqual(buf.maxSamples);
    // The plotted polyline must still read ~0 shortly before the jump and ~0.45 just after it.
    expect(interpolatedQ(buf.samples, 'a', 100)).toBeLessThan(0.02);
    expect(interpolatedQ(buf.samples, 'a', 125)).toBeLessThan(0.05);
    expect(interpolatedQ(buf.samples, 'a', 145)).toBeGreaterThan(0.4);
    // The dip minimum (~0.41 around 200 s) must stay visible below the 0.45 plateau.
    expect(interpolatedQ(buf.samples, 'a', 200)).toBeLessThan(0.43);
    // Gauge b stays dry until 330 s.
    expect(interpolatedQ(buf.samples, 'b', 300)).toBeLessThan(0.02);
  });

  it('keeps the sampling interval bounded instead of doubling on every compaction', () => {
    let buf = createHydrographBuffer();
    for (let t = 0; t <= 3600; t += 0.5) {
      buf = recordHydrographTelemetry(buf, makeTelemetry(t, 30, [{ id: 'r', q: 0.01 * t }]));
    }
    expect(buf.samples.length).toBeLessThanOrEqual(buf.maxSamples);
    // A steady linear rise is coalesced, so the store never needs a coarse (> 60 s) grid for 1 h of data.
    expect(buf.minIntervalSec).toBeLessThan(60);
    expect(interpolatedQ(buf.samples, 'r', 1800)).toBeCloseTo(18, 1);
  });

  it('flags only chord-collinear tails without rain transitions as redundant', () => {
    const scales = { g: 1 };
    expect(isTailRedundant(sample(0, 0), sample(1, 0.5), sample(2, 1), scales)).toBe(true);
    expect(isTailRedundant(sample(0, 0), sample(1, 0), sample(2, 1), scales)).toBe(false);
    expect(isTailRedundant(sample(0, 0, 10), sample(1, 0.5, 20), sample(2, 1, 20), scales)).toBe(false);
    expect(chordDeviation(sample(0, 0), sample(1, 0.2), sample(2, 0), scales)).toBeCloseTo(0.2, 6);
  });

  it('compacts 2:1 while keeping first/last, pinned peaks and step corners', () => {
    const samples: HydrographSample[] = [];
    for (let i = 0; i <= 40; i++) samples.push(sample(i, i < 20 ? 0 : 1));
    const scales = computeDischargeScales(samples);
    expect(scales.g).toBe(1);
    const out = compactHydrographSamples(samples, new Set([33]));
    expect(out.length).toBeLessThan(samples.length);
    expect(out[0]!.simTimeSec).toBe(0);
    expect(out[out.length - 1]!.simTimeSec).toBe(40);
    expect(out.some((s) => s.simTimeSec === 33)).toBe(true);
    // A dry sample must survive immediately before the step at t = 20.
    const lastDry = Math.max(...out.filter((s) => s.gauges.g!.dischargeM3s === 0).map((s) => s.simTimeSec));
    expect(lastDry).toBeGreaterThanOrEqual(18);
  });
});

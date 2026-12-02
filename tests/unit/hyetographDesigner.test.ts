import { describe, expect, it } from 'vitest';
import { compileHyetograph, sampleHyetograph } from '../../src/core/hydro/hyetograph';
import {
  HYETOGRAPH_PRESET_IDS,
  addHyetographSegment,
  buildHyetographPreset,
  formatHyetographDuration,
  removeHyetographSegment,
  sanitizeHyetographSegment,
  summarizeHyetograph,
  updateHyetographSegment,
} from '../../src/ui/editor/hyetographPresets';

describe('Storm Hyetograph Designer presets & segment mutations', () => {
  it('builds valid single-event and 3-day multi-day double-storm presets with accurate summaries', () => {
    for (const presetId of HYETOGRAPH_PRESET_IDS) {
      const storm = buildHyetographPreset(presetId);
      const compiled = compileHyetograph(storm);
      const summary = summarizeHyetograph(storm);
      expect(summary.segmentCount).toBe(storm.segments.length);
      expect(summary.totalDurationSec).toBe(compiled.totalDurationSec);
      expect(summary.totalDepthMm).toBeCloseTo(compiled.totalDepthMm, 6);
      expect(summary.peakIntensityMmPerHr).toBe(compiled.peakIntensityMmPerHr);
    }

    const cloudburst = buildHyetographPreset('cloudburst');
    const cbSum = summarizeHyetograph(cloudburst);
    expect(cbSum.peakIntensityMmPerHr).toBe(75);
    expect(cbSum.totalDepthMm).toBeGreaterThan(50);

    const doubleStorm = buildHyetographPreset('three_day_double');
    const dsCompiled = compileHyetograph(doubleStorm);
    expect(dsCompiled.totalDurationSec).toBe(72 * 3600);
    // Day 1 rain -> Day 2 warm dry gap (t = 24h) -> Day 3 second storm (t = 42h)
    expect(sampleHyetograph(dsCompiled, 5000).intensityMmPerHr).toBe(32);
    expect(sampleHyetograph(dsCompiled, 24 * 3600).intensityMmPerHr).toBe(0);
    expect(sampleHyetograph(dsCompiled, 24 * 3600).tempC).toBe(23);
    expect(sampleHyetograph(dsCompiled, 41 * 3600).intensityMmPerHr).toBe(42);
  });

  it('supports immutable segment add/update/remove and clamps invalid values safely', () => {
    const base = buildHyetographPreset('dry_recession');
    expect(base.segments.length).toBe(1);

    const added = addHyetographSegment(base, { durationSec: 1800, intensityMmPerHr: 45, tempC: 19 });
    expect(base.segments.length).toBe(1);
    expect(added.segments.length).toBe(2);
    expect(added.segments[1]).toEqual({ durationSec: 1800, intensityMmPerHr: 45, tempC: 19 });

    const updated = updateHyetographSegment(added, 1, { intensityMmPerHr: 999, tempC: -999, durationSec: 10 });
    expect(updated.segments[1]).toEqual({ durationSec: 60, intensityMmPerHr: 300, tempC: -40 });

    const removed = removeHyetographSegment(updated, 0);
    expect(removed.segments.length).toBe(1);
    expect(removed.segments[0]!.intensityMmPerHr).toBe(300);

    expect(sanitizeHyetographSegment({ durationSec: Number.NaN, intensityMmPerHr: -5, tempC: Number.POSITIVE_INFINITY }))
      .toEqual({ durationSec: 1800, intensityMmPerHr: 0, tempC: 18 });

    expect(formatHyetographDuration(0)).toBe('0m');
    expect(formatHyetographDuration(1800)).toBe('30m');
    expect(formatHyetographDuration(9000)).toBe('2.5h');
    expect(formatHyetographDuration(72 * 3600)).toBe('3d');
  });
});

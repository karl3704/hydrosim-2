import { describe, expect, it } from 'vitest';
import { type TelemetrySnapshot } from '../../src/core/engine/multiRateScheduler';
import { type GaugeStationSpec } from '../../src/core/hydro/gauges';
import {
  buildHydrographGeometry,
  computeNiceCeiling,
  plotXToSimTime,
  simTimeToPlotX,
} from '../../src/ui/charts/hydrographGeometry';
import { computeGaugeHydrographMetrics } from '../../src/ui/charts/hydrographMetrics';
import {
  createHydrographBuffer,
  findNearestSampleIndex,
  recordHydrographTelemetry,
} from '../../src/ui/charts/hydrographSeries';

function makeTelemetry(
  simTimeSec: number,
  rainMmPerHr: number,
  gauges: ReadonlyArray<{ id: string; q: number; h?: number }>,
): TelemetrySnapshot {
  return {
    simTimeSec,
    dtSweSec: 0.25,
    stepMs: 2.0,
    rainMmPerHr,
    totalOutflowM3s: gauges.reduce((acc, g) => acc + Math.abs(g.q), 0),
    gauges: gauges.map((g) => ({
      id: g.id,
      dischargeM3s: g.q,
      maxDepthM: g.h ?? Math.abs(g.q) * 0.1,
    })),
    massBalance: {
      initialStorageM3: 100,
      currentStorageM3: 100,
      cumRainM3: 0,
      cumInflowM3: 0,
      cumOutflowM3: 0,
      cumEtM3: 0,
      relativeError: 0,
    },
  };
}

describe('Hydrograph series, hydrological metrics & adaptive multi-day compaction', () => {
  it('computes Peak Q, Lag Time (plateau midpoint), Rising Limb, Falling Limb and phase transitions accurately', () => {
    let buf = createHydrographBuffer(240);
    const empty = computeGaugeHydrographMetrics(buf, 'g1');
    expect(empty.phase).toBe('baseflow');
    expect(empty.lagTimeSec).toBeNull();
    expect(empty.risingLimbSec).toBeNull();
    expect(empty.fallingLimbSec).toBeNull();

    // Flat-top storm plateau from t=60..180s at 50 mm/h -> peakRainTimeSec = 120s
    const timeline: Array<[number, number, number]> = [
      [0, 0, 0.2],
      [60, 50, 0.2],
      [120, 50, 0.5],
      [180, 50, 2.5],
      [300, 10, 7.8],
      [420, 0, 12.5], // Peak Q at t=420s -> Lag Time = 420 - 120 = 300s
      [480, 0, 12.2], // Near peak (97.6% of peak) -> 'peak' phase
      [660, 0, 6.0],
      [900, 0, 2.0], // Falling limb: 900 - 420 = 480s
    ];

    for (let i = 0; i < timeline.length; i++) {
      const [t, rain, q] = timeline[i]!;
      buf = recordHydrographTelemetry(buf, makeTelemetry(t, rain, [{ id: 'g1', q, h: q * 0.08 }]));
      if (t === 300) {
        expect(computeGaugeHydrographMetrics(buf, 'g1').phase).toBe('rising');
      } else if (t === 480) {
        expect(computeGaugeHydrographMetrics(buf, 'g1').phase).toBe('peak');
      }
    }

    expect(buf.peakRainMmPerHr).toBe(50);
    expect(buf.peakRainStartSec).toBe(60);
    expect(buf.peakRainEndSec).toBe(180);
    expect(buf.peakRainTimeSec).toBe(120);

    const metrics = computeGaugeHydrographMetrics(buf, 'g1');
    expect(metrics.peakDischargeM3s).toBe(12.5);
    expect(metrics.timeToPeakSec).toBe(420);
    expect(metrics.lagTimeSec).toBe(300);
    expect(metrics.risingStartSec).toBe(120);
    expect(metrics.risingLimbSec).toBe(300);
    expect(metrics.fallingLimbSec).toBe(480);
    expect(metrics.phase).toBe('falling');
    expect(metrics.cumVolumeM3).toBeGreaterThan(4000);
  });

  it('distinguishes Forest vs Urban lag time & peak discharge and normalizes signed transect discharge', () => {
    let buf = createHydrographBuffer(240);
    const steps: Array<[number, number, number, number]> = [
      [0, 60, 0, 0],
      [120, 60, -0.4, 2.8],
      [240, 0, -1.8, 9.5], // Urban peaks early (t=240, lag=180s)
      [420, 0, -4.2, 5.1], // Forest peaks later & lower (t=420, lag=360s)
      [600, 0, -2.5, 1.4],
    ];
    for (const [t, rain, qForestSigned, qUrban] of steps) {
      buf = recordHydrographTelemetry(
        buf,
        makeTelemetry(t, rain, [
          { id: 'forest', q: qForestSigned },
          { id: 'urban', q: qUrban },
        ]),
      );
    }

    const forest = computeGaugeHydrographMetrics(buf, 'forest');
    const urban = computeGaugeHydrographMetrics(buf, 'urban');
    expect(forest.peakDischargeM3s).toBeCloseTo(4.2, 6);
    expect(urban.peakDischargeM3s).toBeCloseTo(9.5, 6);
    expect(forest.lagTimeSec!).toBeGreaterThan(urban.lagTimeSec!);
    expect(forest.peakDischargeM3s).toBeLessThan(urban.peakDischargeM3s);
  });

  it('bounds memory over a 3-day double storm (3,600 samples) while preserving both peaks and exact metrics', () => {
    const maxSamples = 120;
    let buf = createHydrographBuffer(maxSamples);
    const totalSteps = 3600; // 72 hours at 72s intervals = 259,200 s

    for (let i = 0; i < totalSteps; i++) {
      const t = i * 72;
      // Storm #1: 40 mm/h at t = 3600..7200s; Storm #2: 40 mm/h at t = 172800..176400s (equal peak!)
      const inStorm1 = t >= 3600 && t <= 7200;
      const inStorm2 = t >= 172_800 && t <= 176_400;
      const rain = inStorm1 || inStorm2 ? 40 : 0;

      // Synthetic hydrograph response: Storm #1 peaks at t=10800 (Q=14), Storm #2 peaks at t=180000 (Q=18)
      const q1 = 14 * Math.exp(-(((t - 10_800) / 3200) ** 2));
      const q2 = 18 * Math.exp(-(((t - 180_000) / 3600) ** 2));
      const q = 0.5 + q1 + q2;

      buf = recordHydrographTelemetry(buf, makeTelemetry(t, rain, [{ id: 'outlet', q }]));
      expect(buf.samples.length).toBeLessThanOrEqual(maxSamples);
    }

    expect(buf.totalSamplesIngested).toBe(totalSteps);
    expect(buf.compactionCount).toBeGreaterThan(0);
    expect(buf.samples.length).toBeLessThanOrEqual(maxSamples);

    // Strictly monotonic timestamps
    for (let i = 1; i < buf.samples.length; i++) {
      expect(buf.samples[i]!.simTimeSec).toBeGreaterThan(buf.samples[i - 1]!.simTimeSec);
    }

    // Equal-intensity Storm #2 does NOT drag Storm #1's contiguous peak-rain plateau across the 2-day dry gap!
    expect(buf.peakRainStartSec).toBe(3600);
    expect(buf.peakRainEndSec).toBe(7200);
    expect(buf.peakRainTimeSec).toBe(5400);

    // Exact global peak (Storm #2) preserved in tracker and present in compacted samples
    const metrics = computeGaugeHydrographMetrics(buf, 'outlet');
    expect(metrics.peakDischargeM3s).toBeCloseTo(18.5, 4);
    expect(metrics.timeToPeakSec).toBe(180_000);
    expect(buf.samples.some((s) => s.simTimeSec === 180_000)).toBe(true);

    // Storm #1 peak (~14.5 m^3/s around t=10,800s) is STILL preserved in the compacted view (not dropped!)
    const storm1WindowMax = Math.max(
      ...buf.samples
        .filter((s) => s.simTimeSec >= 7200 && s.simTimeSec <= 18_000)
        .map((s) => s.gauges['outlet']?.dischargeM3s ?? 0),
    );
    expect(storm1WindowMax).toBeGreaterThan(13.5);
  });

  it('handles duplicate timestamps, backward reset jumps, and dynamically added gauges cleanly', () => {
    let buf = createHydrographBuffer(64);
    buf = recordHydrographTelemetry(buf, makeTelemetry(0, 10, [{ id: 'g1', q: 0 }]));
    buf = recordHydrographTelemetry(buf, makeTelemetry(0, 45, [{ id: 'g1', q: 0 }]));
    expect(buf.samples.length).toBe(1);
    expect(buf.samples[0]!.rainMmPerHr).toBe(45);

    // Add a new gauge mid-run
    buf = recordHydrographTelemetry(buf, makeTelemetry(60, 45, [{ id: 'g1', q: 1.0 }, { id: 'g2', q: 3.5 }]));
    expect(computeGaugeHydrographMetrics(buf, 'g2').peakDischargeM3s).toBe(3.5);

    // Backward time jump resets buffer automatically
    buf = recordHydrographTelemetry(buf, makeTelemetry(0, 0, [{ id: 'g1', q: 0 }]));
    expect(buf.totalSamplesIngested).toBe(1);
    expect(buf.samples.length).toBe(1);
    expect(buf.trackers['g2']).toBeUndefined();
  });

  it('builds SVG geometry (rain bars, limb areas, lag bracket) and resolves hover scrub indices', () => {
    let buf = createHydrographBuffer(120);
    const data: Array<[number, number, number]> = [
      [0, 30, 0.1],
      [60, 30, 0.2],
      [120, 0, 2.0],
      [180, 0, 5.0],
      [240, 0, 3.0],
      [300, 0, 1.2],
    ];
    for (const [t, rain, q] of data) {
      buf = recordHydrographTelemetry(buf, makeTelemetry(t, rain, [{ id: 'g1', q }]));
    }

    const specs: GaugeStationSpec[] = [{ id: 'g1', labelKey: 'gauge.upstream', cellsA: [1, 1], cellsB: [1, 4] }];
    const metrics = computeGaugeHydrographMetrics(buf, 'g1');
    const geom = buildHydrographGeometry(buf, specs, 'g1', metrics);

    expect(computeNiceCeiling(0.3, 0.5)).toBe(0.5);
    expect(computeNiceCeiling(5.75, 0.5)).toBe(10);
    expect(computeNiceCeiling(32, 10)).toBe(50);

    expect(geom.rainBars.length).toBe(2);
    expect(geom.series.length).toBe(1);
    expect(geom.series[0]!.peakMarker).not.toBeNull();
    expect(geom.risingAreaPath).not.toBeNull();
    expect(geom.fallingAreaPath).not.toBeNull();
    expect(geom.lagBracket).not.toBeNull();
    expect(geom.lagBracket!.xPeakQ).toBeGreaterThan(geom.lagBracket!.xRain);
    expect(geom.lagBracket!.lagTimeSec).toBe(150);

    const x180 = simTimeToPlotX(180, geom.timeMinSec, geom.timeMaxSec);
    expect(plotXToSimTime(x180, geom.timeMinSec, geom.timeMaxSec)).toBeCloseTo(180, 5);
    expect(findNearestSampleIndex(buf.samples, 175)).toBe(3);
    expect(findNearestSampleIndex(buf.samples, -10)).toBe(0);
    expect(findNearestSampleIndex(buf.samples, 9999)).toBe(5);
  });
});

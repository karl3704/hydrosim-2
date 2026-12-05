import { describe, expect, it } from 'vitest';
import { type TelemetrySnapshot } from '../../src/core/engine/multiRateScheduler';
import { type GaugeStationSpec } from '../../src/core/hydro/gauges';
import { type StormHyetograph } from '../../src/core/hydro/hyetograph';
import {
  buildHydrographGeometry,
  computeNiceCeiling,
  plotXToSimTime,
  simTimeToPlotX,
} from '../../src/ui/charts/hydrographGeometry';
import { computeGaugeHydrographMetrics } from '../../src/ui/charts/hydrographMetrics';
import {
  createHydrographBuffer,
  DEFAULT_HYDROGRAPH_MAX_SAMPLES,
  extractRainEventsFromHyetograph,
  findNearestSampleIndex,
  rebindHydrographHyetograph,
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
      cumDrainageM3: 0,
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

  it('computes per-event Lag Time accurately for multi-storm Cases A, B, C and stays consistent after SET_HYETOGRAPH', () => {
    const H = 3600;
    const sampleHyetographRate = (hyeto: StormHyetograph, tSec: number): number => {
      let cursor = 0;
      for (const s of hyeto.segments) {
        if (tSec >= cursor && tSec < cursor + s.durationSec) return s.intensityMmPerHr;
        cursor += s.durationSec;
      }
      return 0;
    };

    // Case A: 40 mm/h (0-1h) + dry (1-7h, 6h gap) + 30 mm/h (7-10h); Q peaks at 9.8h -> expected lag ~= 1.3h
    const hyetoA: StormHyetograph = {
      segments: [
        { durationSec: 1 * H, intensityMmPerHr: 40, tempC: 18 },
        { durationSec: 6 * H, intensityMmPerHr: 0, tempC: 18 },
        { durationSec: 3 * H, intensityMmPerHr: 30, tempC: 18 },
        { durationSec: 4 * H, intensityMmPerHr: 0, tempC: 18 },
      ],
    };
    const eventsA = extractRainEventsFromHyetograph(hyetoA);
    expect(eventsA.length).toBe(2);
    expect(eventsA[0]!.peakPlateauMidSec).toBeCloseTo(0.5 * H, 6);
    expect(eventsA[1]!.peakPlateauMidSec).toBeCloseTo(8.5 * H, 6);

    let bufA = createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, hyetoA);
    for (let t = 0; t <= 12 * H; t += 180) {
      const q1 = 8 * Math.exp(-(((t - 1.4 * H) / (0.6 * H)) ** 2));
      const q2 = 14 * Math.exp(-(((t - 9.8 * H) / (0.8 * H)) ** 2));
      bufA = recordHydrographTelemetry(bufA, makeTelemetry(t, sampleHyetographRate(hyetoA, t), [{ id: 'g1', q: 0.2 + q1 + q2 }]));
    }
    const metricsA = computeGaugeHydrographMetrics(bufA, 'g1');
    expect(metricsA.activeEventIndex).toBe(1);
    expect(metricsA.lagTimeSec! / H).toBeCloseTo(1.3, 1);
    expect(metricsA.eventMetrics[0]!.lagTimeSec! / H).toBeCloseTo(0.9, 1);
    expect(metricsA.eventMetrics[1]!.lagTimeSec! / H).toBeCloseTo(1.3, 1);

    // Case B: 30 mm/h (0-2h) + dry (2-8h, 6h gap) + 30 mm/h (8-10h); Q peaks at 10.6h -> expected lag ~= 1.6h
    const hyetoB: StormHyetograph = {
      segments: [
        { durationSec: 2 * H, intensityMmPerHr: 30, tempC: 18 },
        { durationSec: 6 * H, intensityMmPerHr: 0, tempC: 18 },
        { durationSec: 2 * H, intensityMmPerHr: 30, tempC: 18 },
        { durationSec: 4 * H, intensityMmPerHr: 0, tempC: 18 },
      ],
    };
    let bufB = createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, hyetoB);
    for (let t = 0; t <= 13 * H; t += 180) {
      const q1 = 9 * Math.exp(-(((t - 2.4 * H) / (0.6 * H)) ** 2));
      const q2 = 15 * Math.exp(-(((t - 10.6 * H) / (0.8 * H)) ** 2));
      bufB = recordHydrographTelemetry(bufB, makeTelemetry(t, sampleHyetographRate(hyetoB, t), [{ id: 'g1', q: 0.2 + q1 + q2 }]));
    }
    const metricsB = computeGaugeHydrographMetrics(bufB, 'g1');
    expect(metricsB.activeEventIndex).toBe(1);
    expect(metricsB.lagTimeSec! / H).toBeCloseTo(1.6, 1);

    // Case C: Single event 40 mm/h (0-1h), Q peaks at 1.4h -> expected lag = 0.9h
    const hyetoC: StormHyetograph = {
      segments: [
        { durationSec: 1 * H, intensityMmPerHr: 40, tempC: 18 },
        { durationSec: 4 * H, intensityMmPerHr: 0, tempC: 18 },
      ],
    };
    let bufC = createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, hyetoC);
    for (let t = 0; t <= 4 * H; t += 180) {
      const q = 10 * Math.exp(-(((t - 1.4 * H) / (0.5 * H)) ** 2));
      bufC = recordHydrographTelemetry(bufC, makeTelemetry(t, sampleHyetographRate(hyetoC, t), [{ id: 'g1', q: 0.1 + q }]));
    }
    const metricsC = computeGaugeHydrographMetrics(bufC, 'g1');
    expect(metricsC.activeEventIndex).toBe(0);
    expect(metricsC.lagTimeSec! / H).toBeCloseTo(0.9, 1);

    // SET_HYETOGRAPH mid-run: rebinding from Case C to Case A keeps tracker eventPeaks & lag consistent
    let rebound = rebindHydrographHyetograph(bufC, hyetoA);
    expect(rebound.rainEvents.length).toBe(2);
    expect(rebound.trackers['g1']!.eventPeaks.length).toBe(2);
    for (let t = 4 * H + 180; t <= 12 * H; t += 180) {
      const q2 = 16 * Math.exp(-(((t - 9.8 * H) / (0.7 * H)) ** 2));
      rebound = recordHydrographTelemetry(rebound, makeTelemetry(t, sampleHyetographRate(hyetoA, t), [{ id: 'g1', q: 0.1 + q2 }]));
    }
    const metricsRebound = computeGaugeHydrographMetrics(rebound, 'g1');
    expect(metricsRebound.activeEventIndex).toBe(1);
    expect(metricsRebound.lagTimeSec! / H).toBeCloseTo(1.3, 1);
  });
});

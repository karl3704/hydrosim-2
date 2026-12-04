import { type TimeSeriesPoint } from '../../core/engine/computeBackend';
import { type StormHyetograph } from '../../core/hydro/hyetograph';

/**
 * Upstream inflow estimate for rivers that enter the map from outside (Session 25.3): SCS Curve Number runoff
 * (USDA NRCS, TR-55 / NEH-630) on the upstream area, routed with the SCS dimensionless unit hydrograph.
 * Classroom-grade on purpose: the result is an estimate (shown as ±30–50 %) that the user can always override.
 */

export type HydrologicSoilGroup = 'A' | 'B' | 'C' | 'D';
export type UpstreamCover = 'forest' | 'meadow' | 'mixed' | 'farmland' | 'town';
export type AntecedentMoisture = 'dry' | 'normal' | 'wet';

/** Curve numbers for normal antecedent moisture (AMC II), TR-55 Table 2-2 (rounded, "mixed" = typical rural mix). */
const CN_TABLE: Record<UpstreamCover, readonly [number, number, number, number]> = {
  forest: [36, 60, 73, 79],
  meadow: [39, 61, 74, 80],
  mixed: [52, 69, 79, 84],
  farmland: [67, 78, 85, 89],
  town: [61, 75, 83, 87],
};
const SOIL_INDEX: Record<HydrologicSoilGroup, number> = { A: 0, B: 1, C: 2, D: 3 };

/** Upstream areas above this [km²] are "very large rivers": no automatic estimate, the user enters the discharge. */
export const LARGE_RIVER_KM2 = 500;
/** Typical low-water specific discharge in Central Europe [m³/s per km²] (≈ 10 l/s/km²). */
export const DEFAULT_BASEFLOW_M3S_PER_KM2 = 0.01;
/** The estimate is labelled ±30–50 %: shown range = peak × [0.6, 1.5]. */
export const ESTIMATE_RANGE: readonly [number, number] = [0.6, 1.5];
const MAX_SERIES_POINTS = 400;

/** SCS dimensionless curvilinear unit hydrograph (NEH-630 Ch. 16, Table 16-1): t/Tp → q/qp. */
const DUH_T = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2,
  2.2, 2.4, 2.6, 2.8, 3, 3.2, 3.4, 3.6, 3.8, 4, 4.5, 5];
const DUH_Q = [0, 0.03, 0.1, 0.19, 0.31, 0.47, 0.66, 0.82, 0.93, 0.99, 1, 0.99, 0.93, 0.86, 0.78, 0.68, 0.56, 0.46,
  0.39, 0.33, 0.28, 0.207, 0.147, 0.107, 0.077, 0.055, 0.04, 0.029, 0.021, 0.015, 0.011, 0.005, 0];

export function curveNumber(soil: HydrologicSoilGroup, cover: UpstreamCover, moisture: AntecedentMoisture = 'normal'): number {
  const cn2 = CN_TABLE[cover][SOIL_INDEX[soil]]!;
  if (moisture === 'dry') return (4.2 * cn2) / (10 - 0.058 * cn2);
  if (moisture === 'wet') return (23 * cn2) / (10 + 0.13 * cn2);
  return cn2;
}

/** Cumulative direct runoff [mm] for cumulative rain P [mm] (initial abstraction Ia = 0.2 S). */
export function scsRunoffDepthMm(pMm: number, cn: number): number {
  const s = 25400 / Math.min(99.9, Math.max(1, cn)) - 254;
  const ia = 0.2 * s;
  return pMm <= ia ? 0 : ((pMm - ia) * (pMm - ia)) / (pMm + 0.8 * s);
}

/** Cumulative rain [mm] of a hyetograph at time t [s]. */
export function cumulativeRainMm(storm: StormHyetograph, tSec: number): number {
  let t0 = 0; let p = 0;
  for (const seg of storm.segments) {
    const t1 = t0 + seg.durationSec;
    if (tSec <= t0) break;
    p += (seg.intensityMmPerHr * (Math.min(tSec, t1) - t0)) / 3600;
    t0 = t1;
  }
  return p;
}

export function stormDurationSec(storm: StormHyetograph): number {
  let d = 0;
  for (const seg of storm.segments) d += seg.durationSec;
  return d;
}

/**
 * Lag time [h] from area and relief: main-stream length from Hack's law (L ≈ 1.4·A^0.6 km), mean slope = relief / L,
 * Kirpich time of concentration, lag = 0.6·Tc (SCS). Clamped to 6 min … 48 h.
 */
export function estimateLagHours(areaKm2: number, reliefM: number): number {
  const lengthM = 1400 * Math.max(0.01, areaKm2) ** 0.6;
  const slope = Math.min(0.3, Math.max(0.001, reliefM / lengthM));
  const tcMin = 0.0195 * lengthM ** 0.77 * slope ** -0.385;
  return Math.min(48, Math.max(0.1, (0.6 * tcMin) / 60));
}

export interface InflowEstimateInput {
  readonly areaKm2: number;
  readonly reliefM: number;
  readonly cn: number;
  readonly storm: StormHyetograph;
  readonly baseflowM3sPerKm2?: number;
}

export interface InflowEstimate {
  /** Discharge Q(t) [m³/s] for an `'inflow'` boundary (baseflow + direct runoff). */
  readonly series: readonly TimeSeriesPoint[];
  readonly peakM3s: number;
  readonly peakTimeSec: number;
  readonly lagHours: number;
  /** Direct-runoff volume [m³] (equals runoff depth × area). */
  readonly runoffVolumeM3: number;
  readonly runoffDepthMm: number;
  readonly baseflowM3s: number;
}

/** SCS unit hydrograph ordinates for a 1 mm excess pulse of length `dt` [s], normalised to exactly 1 mm × A. */
function unitHydrograph(areaKm2: number, lagH: number, dtSec: number): Float64Array {
  const tpSec = dtSec / 2 + lagH * 3600;
  const n = Math.max(2, Math.ceil((5 * tpSec) / dtSec) + 1);
  const u = new Float64Array(n);
  let sum = 0;
  for (let k = 0; k < n; k++) {
    const r = (k * dtSec) / tpSec;
    let q = 0;
    for (let j = 1; j < DUH_T.length; j++) {
      if (r <= DUH_T[j]!) { const a = DUH_T[j - 1]!; q = DUH_Q[j - 1]! + ((r - a) / (DUH_T[j]! - a)) * (DUH_Q[j]! - DUH_Q[j - 1]!); break; }
    }
    u[k] = q; sum += q;
  }
  const volume = areaKm2 * 1e3; // 1 mm over A km² [m³]
  const scale = sum > 0 ? volume / (sum * dtSec) : 0;
  for (let k = 0; k < n; k++) u[k]! *= scale;
  return u;
}

/** Estimates the inflow hydrograph of an upstream area for the given storm. */
export function estimateInflowHydrograph(input: InflowEstimateInput): InflowEstimate {
  const area = Math.max(0, input.areaKm2);
  const lagH = estimateLagHours(area, input.reliefM);
  const stormSec = stormDurationSec(input.storm);
  const totalSec = Math.max(stormSec + 5.5 * (lagH * 3600 + 900), 3600);
  const dt = Math.max(60, Math.ceil(totalSec / (MAX_SERIES_POINTS - 1) / 60) * 60);
  const steps = Math.ceil(totalSec / dt);
  const uh = unitHydrograph(area, lagH, dt);
  const base = area * (input.baseflowM3sPerKm2 ?? DEFAULT_BASEFLOW_M3S_PER_KM2);
  const direct = new Float64Array(steps + 1);
  let prevQ = 0;
  for (let i = 0; i < steps; i++) {
    const qCum = scsRunoffDepthMm(cumulativeRainMm(input.storm, (i + 1) * dt), input.cn);
    const excess = qCum - prevQ; prevQ = qCum;
    if (excess <= 0) continue;
    for (let k = 0; k < uh.length && i + k <= steps; k++) direct[i + k]! += excess * uh[k]!;
  }
  const series: TimeSeriesPoint[] = [];
  let peak = base; let peakT = 0;
  for (let i = 0; i <= steps; i++) {
    const q = base + direct[i]!;
    if (q > peak) { peak = q; peakT = i * dt; }
    series.push({ tSec: i * dt, value: Math.round(q * 1000) / 1000 });
  }
  return {
    series, peakM3s: peak, peakTimeSec: peakT, lagHours: lagH,
    runoffVolumeM3: prevQ * area * 1e3, runoffDepthMm: prevQ, baseflowM3s: base,
  };
}

/** Manual peak: scales the estimated shape to the entered peak, or a steady flow when there is no shape. */
export function manualInflowSeries(peakM3s: number, shape: InflowEstimate | null): readonly TimeSeriesPoint[] {
  const q = Math.max(0, peakM3s);
  if (!shape || shape.peakM3s <= 0 || shape.peakM3s === shape.baseflowM3s) return [{ tSec: 0, value: q }];
  const f = q / shape.peakM3s;
  return shape.series.map((p) => ({ tSec: p.tSec, value: Math.round(p.value * f * 1000) / 1000 }));
}

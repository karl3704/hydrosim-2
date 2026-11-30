import {
  NO_BARRIER,
  barrierXIndex,
  barrierYIndex,
  cellIndex,
  type GridConfig,
  type SimStateArena,
} from '../state/arena';
import { computeAudusseHllFaceFlux, createFaceFluxOut, type FaceFluxOut } from '../swe/hllFlux';

const AXIS_X = 0;
const AXIS_Y = 1;

export interface GaugeStationSpec {
  readonly id: string;
  readonly labelKey: string;
  /** Start grid cell coordinate [ix, iy]. */
  readonly cellsA: readonly [number, number];
  /** End grid cell coordinate [ix, iy] (rasterized to interior faces). */
  readonly cellsB: readonly [number, number];
}

export interface GaugeReading {
  readonly id: string;
  /** Signed instantaneous discharge Q(t) = sum(sign * F_h * dx) [m^3/s]. */
  readonly dischargeM3s: number;
  /** Maximum water depth across cells adjacent to the transect [m]. */
  readonly maxDepthM: number;
}

export interface GaugeHydrographStats {
  readonly id: string;
  lastDischargeM3s: number;
  lastMaxDepthM: number;
  peakDischargeM3s: number;
  timeToPeakSec: number;
  maxDepthEverM: number;
  cumVolumeM3: number;
}

/** Precompiled, zero-allocation transect representation over interior SWE faces. */
export interface CompiledGauge {
  readonly id: string;
  readonly labelKey: string;
  readonly faceCount: number;
  /** 0 = interior X-face (left-to-right), 1 = interior Y-face (north-to-south). */
  readonly faceAxis: Uint8Array;
  readonly cellL: Int32Array;
  readonly cellR: Int32Array;
  readonly barrierIdx: Int32Array;
  /** Face orientation sign (+1 / -1) matching right-hand transect normal n = (dy, -dx). */
  readonly sign: Int8Array;
}

interface RawFaceStep {
  axis: number;
  cellL: number;
  cellR: number;
  barrierIdx: number;
  sign: number;
}

function clampInt(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function assertCellCoord(c: readonly [number, number], nx: number, ny: number, label: string): void {
  if (!Number.isInteger(c[0]) || !Number.isInteger(c[1]) || c[0] < 0 || c[0] >= nx || c[1] < 0 || c[1] >= ny) {
    throw new RangeError(`${label} [${c[0]}, ${c[1]}] is outside grid bounds (${nx}x${ny}).`);
  }
}

function pushFace(steps: RawFaceStep[], nx: number, axis: number, a: number, b: number, sign: number): void {
  if (axis === AXIS_X) {
    steps.push({ axis: AXIS_X, cellL: cellIndex(nx, a - 1, b), cellR: cellIndex(nx, a, b), barrierIdx: barrierXIndex(nx, a, b), sign });
  } else {
    steps.push({ axis: AXIS_Y, cellL: cellIndex(nx, a, b - 1), cellR: cellIndex(nx, a, b), barrierIdx: barrierYIndex(nx, a, b), sign });
  }
}

/**
 * Rasterizes a gauge transect from `cellsA` to `cellsB` onto a connected chain of interior
 * faces obeying the discrete divergence theorem with normal `n = (dy, -dx)`:
 * - Vertical (`ax === bx`): inclusive rows along X-face `clamp(ax, 1, nx-1)`; +Q flows East (+x) for `ay <= by`.
 * - Horizontal (`ay === by`): inclusive cols along Y-face `clamp(ay, 1, ny-1)`; +Q flows North (-y) for `ax < bx`.
 * - Diagonal: connected dual-vertex staircase giving exact Euclidean flux with zero staircase overcounting.
 */
export function compileGauge(config: GridConfig, spec: GaugeStationSpec): CompiledGauge {
  const { nx, ny } = config;
  if (!spec.id || spec.id.trim().length === 0) throw new RangeError('GaugeStationSpec.id must be non-empty.');
  assertCellCoord(spec.cellsA, nx, ny, `Gauge "${spec.id}" cellsA`);
  assertCellCoord(spec.cellsB, nx, ny, `Gauge "${spec.id}" cellsB`);

  const [ax, ay] = spec.cellsA;
  const [bx, by] = spec.cellsB;
  const steps: RawFaceStep[] = [];

  if (ax === bx) {
    const fx = clampInt(ax, 1, nx - 1);
    const step = ay <= by ? 1 : -1;
    for (let y = ay; y !== by + step; y += step) pushFace(steps, nx, AXIS_X, fx, y, step);
  } else if (ay === by) {
    const fy = clampInt(ay, 1, ny - 1);
    const step = ax < bx ? 1 : -1;
    for (let x = ax; x !== bx + step; x += step) pushFace(steps, nx, AXIS_Y, x, fy, -step);
  } else {
    let vx = clampInt(ax, 1, nx - 1);
    let vy = clampInt(ay, 1, ny - 1);
    const vx1 = clampInt(bx, 1, nx - 1);
    const vy1 = clampInt(by, 1, ny - 1);
    const dxTotal = Math.abs(vx1 - vx);
    const dyTotal = Math.abs(vy1 - vy);

    if (dxTotal === 0 && dyTotal === 0) {
      pushFace(steps, nx, AXIS_X, vx, ay, 1);
    } else {
      const sx = vx1 >= vx ? 1 : -1;
      const sy = vy1 >= vy ? 1 : -1;
      let ix = 0;
      let iy = 0;
      while (ix < dxTotal || iy < dyTotal) {
        const takeX = iy >= dyTotal || (ix < dxTotal && (2 * ix + 1) * dyTotal <= (2 * iy + 1) * dxTotal);
        if (takeX) {
          pushFace(steps, nx, AXIS_Y, sx > 0 ? vx : vx - 1, vy, -sx);
          vx += sx;
          ix += 1;
        } else {
          pushFace(steps, nx, AXIS_X, vx, sy > 0 ? vy : vy - 1, sy);
          vy += sy;
          iy += 1;
        }
      }
    }
  }

  const faceCount = steps.length;
  const faceAxis = new Uint8Array(faceCount);
  const cellL = new Int32Array(faceCount);
  const cellR = new Int32Array(faceCount);
  const barrierIdx = new Int32Array(faceCount);
  const sign = new Int8Array(faceCount);
  for (let i = 0; i < faceCount; i++) {
    const s = steps[i]!;
    faceAxis[i] = s.axis;
    cellL[i] = s.cellL;
    cellR[i] = s.cellR;
    barrierIdx[i] = s.barrierIdx;
    sign[i] = s.sign;
  }
  return { id: spec.id, labelKey: spec.labelKey, faceCount, faceAxis, cellL, cellR, barrierIdx, sign };
}

/** Compiles an array of gauge station specs and enforces unique IDs. */
export function compileGauges(config: GridConfig, specs: readonly GaugeStationSpec[]): CompiledGauge[] {
  const seen = new Set<string>();
  const compiled: CompiledGauge[] = [];
  for (const spec of specs) {
    if (seen.has(spec.id)) throw new RangeError(`Duplicate gauge station id "${spec.id}".`);
    seen.add(spec.id);
    compiled.push(compileGauge(config, spec));
  }
  return compiled;
}

/**
 * Evaluates exact instantaneous discharge Q(t) = sum(sign * F_h * dx) [m^3/s] and maximum
 * adjacent water depth [m] across a compiled gauge transect using the Audusse/HLL flux kernel.
 */
export function sampleGauge(
  arena: SimStateArena,
  gauge: CompiledGauge,
  fluxOut: FaceFluxOut = createFaceFluxOut(),
): GaugeReading {
  const { dx } = arena.config;
  const { z, h, qx, qy, barrierX, barrierY } = arena;
  const { faceCount, faceAxis, cellL, cellR, barrierIdx, sign } = gauge;

  let fluxSum = 0;
  let maxDepthM = 0;
  for (let i = 0; i < faceCount; i++) {
    const iL = cellL[i]!;
    const iR = cellR[i]!;
    const hL = h[iL] ?? 0;
    const hR = h[iR] ?? 0;
    if (hL > maxDepthM) maxDepthM = hL;
    if (hR > maxDepthM) maxDepthM = hR;
    if (hL <= 0 && hR <= 0) continue;

    if (faceAxis[i] === AXIS_X) {
      computeAudusseHllFaceFlux(
        z[iL] ?? 0, hL, qx[iL] ?? 0, qy[iL] ?? 0,
        z[iR] ?? 0, hR, qx[iR] ?? 0, qy[iR] ?? 0,
        barrierX[barrierIdx[i]!] ?? NO_BARRIER,
        fluxOut,
      );
    } else {
      computeAudusseHllFaceFlux(
        z[iL] ?? 0, hL, qy[iL] ?? 0, qx[iL] ?? 0,
        z[iR] ?? 0, hR, qy[iR] ?? 0, qx[iR] ?? 0,
        barrierY[barrierIdx[i]!] ?? NO_BARRIER,
        fluxOut,
      );
    }
    fluxSum += (sign[i] ?? 1) * fluxOut.fh;
  }
  return { id: gauge.id, dischargeM3s: fluxSum * dx, maxDepthM };
}

/** Samples all compiled gauges using a shared reusable FaceFluxOut container. */
export function sampleGauges(
  arena: SimStateArena,
  gauges: readonly CompiledGauge[],
  fluxOut: FaceFluxOut = createFaceFluxOut(),
): GaugeReading[] {
  const readings: GaugeReading[] = new Array<GaugeReading>(gauges.length);
  for (let i = 0; i < gauges.length; i++) readings[i] = sampleGauge(arena, gauges[i]!, fluxOut);
  return readings;
}

export function createGaugeHydrographStats(gaugeId: string): GaugeHydrographStats {
  return { id: gaugeId, lastDischargeM3s: 0, lastMaxDepthM: 0, peakDischargeM3s: 0, timeToPeakSec: 0, maxDepthEverM: 0, cumVolumeM3: 0 };
}

/** Updates running hydrograph summary metrics (peak Q, time-to-peak, cumulative volume). */
export function updateGaugeHydrographStats(
  stats: GaugeHydrographStats,
  reading: GaugeReading,
  simTimeSec: number,
  dtSec: number,
): void {
  stats.lastDischargeM3s = reading.dischargeM3s;
  stats.lastMaxDepthM = reading.maxDepthM;
  if (reading.dischargeM3s > stats.peakDischargeM3s) {
    stats.peakDischargeM3s = reading.dischargeM3s;
    stats.timeToPeakSec = simTimeSec;
  }
  if (reading.maxDepthM > stats.maxDepthEverM) stats.maxDepthEverM = reading.maxDepthM;
  if (dtSec > 0) stats.cumVolumeM3 += reading.dischargeM3s * dtSec;
}

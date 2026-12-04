import { type BoundarySide, type BoundarySpec, type BoundaryType, type TimeSeriesPoint } from '../engine/computeBackend';
import { NO_BARRIER, barrierXIndex, barrierYIndex, type GridConfig, type SimStateArena } from '../state/arena';
import { H_EPS } from '../swe/hllFlux';
import { compileWallInflow, type CompiledWallInflow } from './boundaryWallInflow';

export const BC_WALL = 0;
export const BC_OPEN = 1;
export const BC_INFLOW = 2;
export const BC_FIXED_STAGE = 3;
export const BC_FREE_OUTFALL = 4;
export const BOUNDARY_TIME_EPS_SEC = 1e-12;
export const ALL_SIDES: readonly BoundarySide[] = ['W', 'E', 'N', 'S'];

const THALWEG_TOL_M = 0.05;
const BC_CODE: Record<BoundaryType, number> = {
  wall: BC_WALL, open: BC_OPEN, inflow: BC_INFLOW, fixed_stage: BC_FIXED_STAGE, free_outfall: BC_FREE_OUTFALL,
};

export interface CompiledSide {
  readonly types: Uint8Array;
  readonly specIdx: Int16Array;
}

export interface CompiledBoundaries {
  readonly nx: number;
  readonly ny: number;
  readonly specs: readonly BoundarySpec[];
  readonly W: CompiledSide;
  readonly E: CompiledSide;
  readonly N: CompiledSide;
  readonly S: CompiledSide;
  readonly inflowScratch: Float64Array;
  /** Inflows through map-shape walls (Session 25.3), in spec order. */
  readonly wallInflows: readonly CompiledWallInflow[];
}

export interface BoundaryMassFlux {
  readonly inflowM3: number;
  readonly outflowM3: number;
}

function makeSide(len: number): CompiledSide {
  const specIdx = new Int16Array(len);
  specIdx.fill(-1);
  return { types: new Uint8Array(len), specIdx };
}

/** Piecewise-linear time-series evaluation with constant endpoint clamping. */
export function evaluateTimeSeries(
  series: ReadonlyArray<TimeSeriesPoint> | undefined,
  tSec: number,
): number {
  if (!series || series.length === 0) return 0;
  const first = series[0]!;
  if (series.length === 1 || tSec <= first.tSec) return first.value;
  const last = series[series.length - 1]!;
  if (tSec >= last.tSec) return last.value;
  for (let i = 1; i < series.length; i++) {
    const p1 = series[i]!;
    if (tSec <= p1.tSec) {
      const p0 = series[i - 1]!;
      const span = p1.tSec - p0.tSec;
      return span <= 0 ? p1.value : p0.value + ((tSec - p0.tSec) / span) * (p1.value - p0.value);
    }
  }
  return last.value;
}

/**
 * Validates and compiles boundary specs into O(1) perimeter lookup tables.
 * GIS/Three.js row-major convention: W: x=0, E: x=nx-1, N: y=0, S: y=ny-1.
 */
export function compileBoundaries(
  config: GridConfig,
  specs: readonly BoundarySpec[],
  /** Map shape (Session 25.1): edge positions whose cell is outside (0) become inert walls. */
  cellMask?: Uint8Array | null,
): CompiledBoundaries {
  const { nx, ny } = config;
  const compiled: CompiledBoundaries = {
    nx,
    ny,
    specs: [...specs],
    W: makeSide(ny),
    E: makeSide(ny),
    N: makeSide(nx),
    S: makeSide(nx),
    inflowScratch: new Float64Array(Math.max(nx, ny)),
    wallInflows: [],
  };
  const wallInflows: CompiledWallInflow[] = [];

  for (let sIdx = 0; sIdx < specs.length; sIdx++) {
    const spec = specs[sIdx]!;
    if (!spec || typeof spec !== 'object') throw new RangeError(`Boundary spec[${sIdx}] must be an object.`);
    if (spec.side !== 'W' && spec.side !== 'E' && spec.side !== 'N' && spec.side !== 'S') {
      throw new RangeError(`Invalid boundary side "${String((spec as { side?: unknown }).side)}".`);
    }
    if (!Object.prototype.hasOwnProperty.call(BC_CODE, spec.type)) {
      throw new RangeError(`Unknown boundary type "${String((spec as { type?: unknown }).type)}" on ${spec.side}.`);
    }
    const sideLen = spec.side === 'N' || spec.side === 'S' ? nx : ny;
    const isWall = spec.wallCells !== undefined;
    if (!isWall && (!Number.isInteger(spec.rangeStart) || !Number.isInteger(spec.rangeEnd) || spec.rangeStart < 0 || spec.rangeEnd >= sideLen || spec.rangeStart > spec.rangeEnd)) {
      throw new RangeError(`Invalid boundary range [${spec.rangeStart}, ${spec.rangeEnd}] on ${spec.side}.`);
    }
    let prevT = Number.NEGATIVE_INFINITY;
    for (const pt of spec.series ?? []) {
      if (!Number.isFinite(pt.tSec) || !Number.isFinite(pt.value) || pt.tSec < prevT) {
        throw new RangeError(`Invalid boundary series on ${spec.side}.`);
      }
      if (spec.type === 'inflow' && pt.value < 0) {
        throw new RangeError(`Inflow Q(t) must be >= 0, got ${pt.value}.`);
      }
      prevT = pt.tSec;
    }
    if (isWall) { wallInflows.push(compileWallInflow(config, spec, sIdx, cellMask)); continue; }
    const target = compiled[spec.side];
    const code = BC_CODE[spec.type];
    for (let p = spec.rangeStart; p <= spec.rangeEnd; p++) {
      const outside = cellMask != null && cellMask[boundaryCellIdx(spec.side, nx, ny, p)] === 0;
      target.types[p] = outside ? BC_WALL : code;
      target.specIdx[p] = outside ? -1 : sIdx;
    }
  }
  return wallInflows.length > 0 ? { ...compiled, wallInflows } : compiled;
}

export function boundaryCellIdx(side: BoundarySide, nx: number, ny: number, p: number): number {
  if (side === 'W') return p * nx;
  if (side === 'E') return p * nx + (nx - 1);
  return side === 'N' ? p : (ny - 1) * nx + p;
}

export function boundaryBarrier(arena: SimStateArena, side: BoundarySide, p: number): number {
  const { nx, ny } = arena.config;
  if (side === 'W') return arena.barrierX[barrierXIndex(nx, 0, p)] ?? NO_BARRIER;
  if (side === 'E') return arena.barrierX[barrierXIndex(nx, nx, p)] ?? NO_BARRIER;
  return side === 'N'
    ? (arena.barrierY[barrierYIndex(nx, p, 0)] ?? NO_BARRIER)
    : (arena.barrierY[barrierYIndex(nx, p, ny)] ?? NO_BARRIER);
}

/** Returns the earliest boundary time-series knot strictly after simTimeSec, or null. */
export function getNextBoundaryTransitionSec(
  compiled: CompiledBoundaries,
  simTimeSec: number,
): number | null {
  let next: number | null = null;
  for (const spec of compiled.specs) {
    if ((spec.type !== 'inflow' && spec.type !== 'fixed_stage') || !spec.series) continue;
    for (const pt of spec.series) {
      if (pt.tSec > simTimeSec + BOUNDARY_TIME_EPS_SEC) {
        if (next === null || pt.tSec < next) next = pt.tSec;
        break;
      }
    }
  }
  return next;
}

function maxSeriesInInterval(
  series: ReadonlyArray<TimeSeriesPoint> | undefined,
  tStartSec: number,
  tEndSec: number,
): number {
  let maxVal = Math.max(evaluateTimeSeries(series, tStartSec), evaluateTimeSeries(series, tEndSec));
  if (!series) return maxVal;
  for (const pt of series) {
    if (pt.tSec > tStartSec && pt.tSec < tEndSec && pt.value > maxVal) maxVal = pt.value;
  }
  return maxVal;
}

/** Returns true if any inflow or fixed_stage boundary can inject water anywhere within [tStartSec, tEndSec]. */
export function hasActiveBoundaryInWindow(
  arena: SimStateArena,
  compiled: CompiledBoundaries,
  tStartSec: number,
  tEndSec: number,
): boolean {
  const { nx, ny } = arena.config;
  for (const spec of compiled.specs) {
    if (spec.type === 'inflow') {
      if (maxSeriesInInterval(spec.series, tStartSec, tEndSec) > 0) return true;
    } else if (spec.type === 'fixed_stage') {
      const maxEta = maxSeriesInInterval(spec.series, tStartSec, tEndSec);
      for (let p = spec.rangeStart; p <= spec.rangeEnd; p++) {
        const cIdx = boundaryCellIdx(spec.side, nx, ny, p);
        if (maxEta > (arena.z[cIdx] ?? 0) || (arena.h[cIdx] ?? 0) > 0) return true;
      }
    }
  }
  return false;
}

export function distributeInflowForSide(
  arena: SimStateArena,
  compiled: CompiledBoundaries,
  side: BoundarySide,
  simTimeSec: number,
): void {
  const { nx, ny, dx } = arena.config;
  const sideLen = side === 'N' || side === 'S' ? nx : ny;
  const sideData = compiled[side];
  const qOut = compiled.inflowScratch;
  qOut.fill(0, 0, sideLen);

  for (let sIdx = 0; sIdx < compiled.specs.length; sIdx++) {
    const spec = compiled.specs[sIdx]!;
    if (spec.side !== side || spec.type !== 'inflow') continue;
    const qTotal = evaluateTimeSeries(spec.series, simTimeSec);
    if (qTotal <= 0) continue;

    let wetSum = 0;
    let zMin = Number.POSITIVE_INFINITY;
    for (let p = spec.rangeStart; p <= spec.rangeEnd; p++) {
      if (sideData.types[p] !== BC_INFLOW || sideData.specIdx[p] !== sIdx) continue;
      const cIdx = boundaryCellIdx(side, nx, ny, p);
      const hi = arena.h[cIdx] ?? 0;
      if (hi > H_EPS) wetSum += hi;
      zMin = Math.min(zMin, arena.z[cIdx] ?? 0);
    }

    let denom = wetSum;
    if (wetSum <= 0) {
      for (let p = spec.rangeStart; p <= spec.rangeEnd; p++) {
        if (sideData.types[p] !== BC_INFLOW || sideData.specIdx[p] !== sIdx) continue;
        if ((arena.z[boundaryCellIdx(side, nx, ny, p)] ?? 0) <= zMin + THALWEG_TOL_M) denom += 1;
      }
    }
    if (denom <= 0) continue;

    const scale = qTotal / (dx * denom);
    for (let p = spec.rangeStart; p <= spec.rangeEnd; p++) {
      if (sideData.types[p] !== BC_INFLOW || sideData.specIdx[p] !== sIdx) continue;
      const cIdx = boundaryCellIdx(side, nx, ny, p);
      if (wetSum > 0) {
        const hi = arena.h[cIdx] ?? 0;
        if (hi > H_EPS) qOut[p] = hi * scale;
      } else if ((arena.z[cIdx] ?? 0) <= zMin + THALWEG_TOL_M) {
        qOut[p] = scale;
      }
    }
  }
}

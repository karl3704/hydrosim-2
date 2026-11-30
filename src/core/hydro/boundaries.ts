import {
  type BoundarySide,
  type BoundarySpec,
  type BoundaryType,
  type TimeSeriesPoint,
} from '../engine/computeBackend';
import {
  NO_BARRIER,
  barrierXIndex,
  barrierYIndex,
  type GridConfig,
  type SimStateArena,
} from '../state/arena';
import { TILE_INACTIVE, markCellActive, markRectActive } from '../state/tileMask';
import {
  GRAVITY,
  HALF_GRAVITY,
  H_EPS,
  computeAudusseHllFaceFlux,
  type FaceFluxOut,
} from '../swe/hllFlux';
import { recordMassFluxes, type MassBalanceLedger } from './massBalance';

const BC_WALL = 0;
const BC_OPEN = 1;
const BC_INFLOW = 2;
const BC_FIXED_STAGE = 3;
const THALWEG_TOL_M = 0.05;
const ALL_SIDES: readonly BoundarySide[] = ['W', 'E', 'N', 'S'];
const BC_CODE: Record<BoundaryType, number> = { wall: 0, open: 1, inflow: 2, fixed_stage: 3 };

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
  };

  for (let sIdx = 0; sIdx < specs.length; sIdx++) {
    const spec = specs[sIdx]!;
    const sideLen = spec.side === 'N' || spec.side === 'S' ? nx : ny;
    if (
      !Number.isInteger(spec.rangeStart) ||
      !Number.isInteger(spec.rangeEnd) ||
      spec.rangeStart < 0 ||
      spec.rangeEnd >= sideLen ||
      spec.rangeStart > spec.rangeEnd
    ) {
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
    const target = compiled[spec.side];
    const code = BC_CODE[spec.type];
    for (let p = spec.rangeStart; p <= spec.rangeEnd; p++) {
      target.types[p] = code;
      target.specIdx[p] = sIdx;
    }
  }
  return compiled;
}

function boundaryCellIdx(side: BoundarySide, nx: number, ny: number, p: number): number {
  if (side === 'W') return p * nx;
  if (side === 'E') return p * nx + (nx - 1);
  return side === 'N' ? p : (ny - 1) * nx + p;
}

function boundaryBarrier(arena: SimStateArena, side: BoundarySide, p: number): number {
  const { nx, ny } = arena.config;
  if (side === 'W') return arena.barrierX[barrierXIndex(nx, 0, p)] ?? NO_BARRIER;
  if (side === 'E') return arena.barrierX[barrierXIndex(nx, nx, p)] ?? NO_BARRIER;
  return side === 'N'
    ? (arena.barrierY[barrierYIndex(nx, p, 0)] ?? NO_BARRIER)
    : (arena.barrierY[barrierYIndex(nx, p, ny)] ?? NO_BARRIER);
}

function distributeInflowForSide(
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

/** Activates tiles touching inflow or submerged fixed-stage boundaries (with cardinal halo). */
export function activateBoundaryTiles(
  arena: SimStateArena,
  compiled: CompiledBoundaries,
  simTimeSec: number,
): void {
  const { nx, ny } = arena.config;
  for (const spec of compiled.specs) {
    if (spec.type === 'inflow' && evaluateTimeSeries(spec.series, simTimeSec) > 0) {
      if (spec.side === 'W') markRectActive(arena, 0, spec.rangeStart, 0, spec.rangeEnd, 'cardinal');
      else if (spec.side === 'E') markRectActive(arena, nx - 1, spec.rangeStart, nx - 1, spec.rangeEnd, 'cardinal');
      else if (spec.side === 'N') markRectActive(arena, spec.rangeStart, 0, spec.rangeEnd, 0, 'cardinal');
      else markRectActive(arena, spec.rangeStart, ny - 1, spec.rangeEnd, ny - 1, 'cardinal');
    } else if (spec.type === 'fixed_stage') {
      const etaBc = evaluateTimeSeries(spec.series, simTimeSec);
      for (let p = spec.rangeStart; p <= spec.rangeEnd; p++) {
        const cIdx = boundaryCellIdx(spec.side, nx, ny, p);
        if (etaBc > (arena.z[cIdx] ?? 0) || (arena.h[cIdx] ?? 0) > 0) {
          const x = spec.side === 'W' ? 0 : spec.side === 'E' ? nx - 1 : p;
          const y = spec.side === 'N' ? 0 : spec.side === 'S' ? ny - 1 : p;
          markCellActive(arena, x, y, 'cardinal');
        }
      }
    }
  }
}

/** Computes maximum wave speed imposed by inflow or fixed-stage boundaries for CFL safety. */
export function computeBoundaryMaxWaveSpeed(
  arena: SimStateArena,
  compiled: CompiledBoundaries,
  simTimeSec: number,
): number {
  const { nx, ny } = arena.config;
  let maxSpeed = 0;
  for (const side of ALL_SIDES) {
    distributeInflowForSide(arena, compiled, side, simTimeSec);
    const sideLen = side === 'N' || side === 'S' ? nx : ny;
    const sideData = compiled[side];
    for (let p = 0; p < sideLen; p++) {
      const bc = sideData.types[p] ?? BC_WALL;
      const cIdx = boundaryCellIdx(side, nx, ny, p);
      if (bc === BC_INFLOW) {
        const qIn = compiled.inflowScratch[p] ?? 0;
        if (qIn > 0) {
          const hBc = Math.max(arena.h[cIdx] ?? 0, Math.cbrt((qIn * qIn) / GRAVITY));
          maxSpeed = Math.max(maxSpeed, qIn / hBc + Math.sqrt(GRAVITY * hBc));
        }
      } else if (bc === BC_FIXED_STAGE) {
        const spec = compiled.specs[sideData.specIdx[p] ?? -1];
        if (spec) {
          const hG = Math.max(0, evaluateTimeSeries(spec.series, simTimeSec) - (arena.z[cIdx] ?? 0));
          maxSpeed = Math.max(maxSpeed, Math.sqrt(GRAVITY * hG));
        }
      }
    }
  }
  return maxSpeed;
}

/** Evaluates all domain boundary faces, updates arena.scratchFlux*, and couples MassBalanceLedger. */
export function applyBoundaryFluxes(
  arena: SimStateArena,
  compiled: CompiledBoundaries,
  simTimeSec: number,
  dt: number,
  fluxOut: FaceFluxOut,
  ledger?: MassBalanceLedger | null,
): BoundaryMassFlux {
  const { nx, ny, dx } = arena.config;
  const tilesX = nx >> 4;
  const { z, h, qx, qy, activeTiles, scratchFluxH, scratchFluxQx, scratchFluxQy } = arena;
  const volScale = dx * dt;
  let inflowM3 = 0;
  let outflowM3 = 0;

  for (const side of ALL_SIDES) {
    distributeInflowForSide(arena, compiled, side, simTimeSec);
    const isX = side === 'W' || side === 'E';
    const outward = side === 'E' || side === 'S' ? 1 : -1;
    const sideLen = isX ? ny : nx;
    const sideData = compiled[side];
    const scratchQn = isX ? scratchFluxQx : scratchFluxQy;
    const scratchQt = isX ? scratchFluxQy : scratchFluxQx;

    for (let p = 0; p < sideLen; p++) {
      const tx = side === 'W' ? 0 : side === 'E' ? (nx - 1) >> 4 : p >> 4;
      const ty = side === 'N' ? 0 : side === 'S' ? (ny - 1) >> 4 : p >> 4;
      if ((activeTiles[ty * tilesX + tx] ?? 0) === TILE_INACTIVE) continue;

      const cIdx = boundaryCellIdx(side, nx, ny, p);
      const zIn = z[cIdx] ?? 0;
      const hIn = h[cIdx] ?? 0;
      const qnIn = isX ? (qx[cIdx] ?? 0) : (qy[cIdx] ?? 0);
      const qtIn = isX ? (qy[cIdx] ?? 0) : (qx[cIdx] ?? 0);
      const bc = sideData.types[p] ?? BC_WALL;

      if (bc === BC_INFLOW) {
        const qIn = compiled.inflowScratch[p] ?? 0;
        if (qIn > 0) {
          const hBc = Math.max(hIn, Math.cbrt((qIn * qIn) / GRAVITY));
          const fqn = qIn * (qIn / hBc) + HALF_GRAVITY * hIn * hIn;
          scratchFluxH[cIdx] = (scratchFluxH[cIdx] ?? 0) + qIn;
          scratchQn[cIdx] = (scratchQn[cIdx] ?? 0) + Math.fround(-outward * fqn);
          inflowM3 += qIn * volScale;
          continue;
        }
      }

      let hG = hIn;
      let qnG = -qnIn;
      let qtG = qtIn;
      let zB = NO_BARRIER;
      if (bc === BC_OPEN) {
        if (hIn <= 0) continue;
        hG = 0;
        qnG = 0;
        qtG = 0;
        zB = boundaryBarrier(arena, side, p);
      } else if (bc === BC_FIXED_STAGE) {
        const spec = compiled.specs[sideData.specIdx[p] ?? -1];
        hG = Math.max(0, (spec ? evaluateTimeSeries(spec.series, simTimeSec) : zIn) - zIn);
        if (hIn <= 0 && hG <= 0) continue;
        qnG = 0;
        qtG = 0;
        zB = boundaryBarrier(arena, side, p);
      } else if (hIn <= 0) continue;

      if (outward === 1) computeAudusseHllFaceFlux(zIn, hIn, qnIn, qtIn, zIn, hG, qnG, qtG, zB, fluxOut);
      else computeAudusseHllFaceFlux(zIn, hG, qnG, qtG, zIn, hIn, qnIn, qtIn, zB, fluxOut);

      const fh = bc === BC_WALL || bc === BC_INFLOW || (bc === BC_OPEN && outward * fluxOut.fh < 0) ? 0 : fluxOut.fh;
      scratchFluxH[cIdx] = (scratchFluxH[cIdx] ?? 0) - outward * fh;
      scratchQn[cIdx] = (scratchQn[cIdx] ?? 0) + Math.fround(-outward * fluxOut.fqn + (outward === 1 ? fluxOut.srcL : fluxOut.srcR));
      scratchQt[cIdx] = (scratchQt[cIdx] ?? 0) - outward * fluxOut.fqt;

      if (bc === BC_OPEN || bc === BC_FIXED_STAGE) {
        const netOutVol = outward * fh * volScale;
        if (netOutVol > 0) outflowM3 += netOutVol;
        else if (netOutVol < 0) inflowM3 += -netOutVol;
      }
    }
  }

  if (ledger && (inflowM3 > 0 || outflowM3 > 0)) recordMassFluxes(ledger, { inflowM3, outflowM3 });
  return { inflowM3, outflowM3 };
}

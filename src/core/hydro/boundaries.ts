import { NO_BARRIER, type SimStateArena } from '../state/arena';
import { TILE_INACTIVE, markCellActive, markRectActive } from '../state/tileMask';
import {
  GRAVITY,
  HALF_GRAVITY,
  computeAudusseHllFaceFlux,
  type FaceFluxOut,
} from '../swe/hllFlux';
import {
  ALL_SIDES,
  BC_FIXED_STAGE,
  BC_FREE_OUTFALL,
  BC_INFLOW,
  BC_OPEN,
  BC_WALL,
  boundaryBarrier,
  boundaryCellIdx,
  distributeInflowForSide,
  evaluateTimeSeries,
  type BoundaryMassFlux,
  type CompiledBoundaries,
} from './boundaryInflow';
import { activateWallInflowTiles, applyWallInflowFluxes, distributeWallInflow, wallInflowWaveSpeed } from './boundaryWallInflow';
import { recordMassFluxes, type MassBalanceLedger } from './massBalance';

export {
  compileBoundaries,
  evaluateTimeSeries,
  getNextBoundaryTransitionSec,
  hasActiveBoundaryInWindow,
  type BoundaryMassFlux,
  type CompiledBoundaries,
  type CompiledSide,
} from './boundaryInflow';

/** Activates tiles touching inflow or submerged fixed-stage boundaries (with cardinal halo). */
export function activateBoundaryTiles(
  arena: SimStateArena,
  compiled: CompiledBoundaries,
  simTimeSec: number,
): void {
  const { nx, ny } = arena.config;
  for (const w of compiled.wallInflows) {
    if (evaluateTimeSeries(compiled.specs[w.specIdx]!.series, simTimeSec) > 0) activateWallInflowTiles(arena, w);
  }
  for (const spec of compiled.specs) {
    if (spec.wallCells !== undefined) continue;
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
  for (const w of compiled.wallInflows) {
    distributeWallInflow(arena, w, evaluateTimeSeries(compiled.specs[w.specIdx]!.series, simTimeSec));
    maxSpeed = Math.max(maxSpeed, wallInflowWaveSpeed(arena, w));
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
        // Spec-compliant OPEN_TRANSMISSIVE: zero-gradient depth, non-inward normal discharge.
        hG = hIn;
        qnG = outward * Math.max(0, outward * qnIn);
        qtG = qtIn;
        zB = boundaryBarrier(arena, side, p);
      } else if (bc === BC_FREE_OUTFALL) {
        if (hIn <= 0) continue;
        // Dry-ghost critical overfall for steep chutes / free-draining outlets.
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

      const isOutflowOnly = bc === BC_OPEN || bc === BC_FREE_OUTFALL;
      const fh = bc === BC_WALL || bc === BC_INFLOW || (isOutflowOnly && outward * fluxOut.fh < 0) ? 0 : fluxOut.fh;
      scratchFluxH[cIdx] = (scratchFluxH[cIdx] ?? 0) - outward * fh;
      scratchQn[cIdx] = (scratchQn[cIdx] ?? 0) + Math.fround(-outward * fluxOut.fqn + (outward === 1 ? fluxOut.srcL : fluxOut.srcR));
      scratchQt[cIdx] = (scratchQt[cIdx] ?? 0) - outward * fluxOut.fqt;

      if (isOutflowOnly || bc === BC_FIXED_STAGE) {
        const netOutVol = outward * fh * volScale;
        if (netOutVol > 0) outflowM3 += netOutVol;
        else if (netOutVol < 0) inflowM3 += -netOutVol;
      }
    }
  }

  for (const w of compiled.wallInflows) {
    distributeWallInflow(arena, w, evaluateTimeSeries(compiled.specs[w.specIdx]!.series, simTimeSec));
    inflowM3 += applyWallInflowFluxes(arena, w, dt);
  }

  if (ledger && (inflowM3 > 0 || outflowM3 > 0)) recordMassFluxes(ledger, { inflowM3, outflowM3 });
  return { inflowM3, outflowM3 };
}

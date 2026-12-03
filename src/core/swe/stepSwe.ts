import { type BoundarySpec, type ComputeBackend, type SweStepResult } from '../engine/computeBackend';
import {
  activateBoundaryTiles,
  applyBoundaryFluxes,
  compileBoundaries,
  computeBoundaryMaxWaveSpeed,
  type CompiledBoundaries,
} from '../hydro/boundaries';
import { type MassBalanceLedger } from '../hydro/massBalance';
import { TILE_SIZE, barrierXIndex, barrierYIndex, type SimStateArena } from '../state/arena';
import { TILE_INACTIVE, countActiveTiles, rebuildActiveTiles } from '../state/tileMask';
import { applyManningFrictionActiveTiles, computeCflTimestep } from './friction';
import { computeAudusseHllFaceFlux, createFaceFluxOut, type FaceFluxOut } from './hllFlux';

export interface StepSweOptions {
  readonly simTimeSec?: number;
  readonly cfl?: number;
  readonly dtMin?: number;
  readonly ledger?: MassBalanceLedger | null;
  readonly forceAllTiles?: boolean;
  readonly fluxOut?: FaceFluxOut;
  /** Optional Kahan carry buffers eliminating long-run Float32 trickle mass drift. */
  readonly hCarry?: Float32Array;
  readonly hPrev?: Float32Array;
  /** Skip rebuildActiveTiles when caller already rebuilt & activated boundary tiles. */
  readonly skipTileRebuild?: boolean;
}

export interface StepSweDetails extends SweStepResult {
  readonly inflowM3: number;
  readonly outflowM3: number;
  readonly activeTileCount: number;
  readonly clampedNegativeDepthM3: number;
}

export interface CpuTsBackendOptions {
  readonly cfl?: number;
  readonly dtMin?: number;
  readonly forceAllTiles?: boolean;
  readonly ledger?: MassBalanceLedger | null;
}

const EMPTY_STEP: StepSweDetails = {
  dtUsed: 0, maxVel: 0, inflowM3: 0, outflowM3: 0, activeTileCount: 0, clampedNegativeDepthM3: 0,
};

function clearActiveTileScratch(arena: SimStateArena): void {
  const { nx, ny } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const { activeTiles, scratchFluxH, scratchFluxQx, scratchFluxQy } = arena;
  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty << 4;
    for (let tx = 0; tx < tilesX; tx++) {
      if (activeTiles[ty * tilesX + tx] === TILE_INACTIVE) continue;
      const x0 = tx << 4;
      for (let ly = 0; ly < TILE_SIZE; ly++) {
        const start = (y0 + ly) * nx + x0;
        scratchFluxH.fill(0, start, start + TILE_SIZE);
        scratchFluxQx.fill(0, start, start + TILE_SIZE);
        scratchFluxQy.fill(0, start, start + TILE_SIZE);
      }
    }
  }
}

/** Evaluates interior X/Y faces owned by active 16x16 tiles (zero overlap, zero gaps). */
function accumulateInteriorFluxes(arena: SimStateArena, fluxOut: FaceFluxOut): void {
  const { nx, ny } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const { activeTiles, z, h, qx, qy, barrierX, barrierY, scratchFluxH, scratchFluxQx, scratchFluxQy } = arena;

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty << 4;
    const y1 = y0 + TILE_SIZE;
    const fyStart = y0 === 0 ? 1 : y0;
    for (let tx = 0; tx < tilesX; tx++) {
      if (activeTiles[ty * tilesX + tx] === TILE_INACTIVE) continue;
      const x0 = tx << 4;
      const x1 = x0 + TILE_SIZE;
      const fxStart = x0 === 0 ? 1 : x0;

      for (let y = y0; y < y1; y++) {
        const row = y * nx;
        const bRow = barrierXIndex(nx, 0, y);
        for (let fx = fxStart; fx < x1; fx++) {
          const iL = row + fx - 1;
          const iR = iL + 1;
          const hL = h[iL]!;
          const hR = h[iR]!;
          if (hL <= 0 && hR <= 0) continue;
          computeAudusseHllFaceFlux(
            z[iL]!, hL, qx[iL]!, qy[iL]!,
            z[iR]!, hR, qx[iR]!, qy[iR]!,
            barrierX[bRow + fx]!,
            fluxOut,
          );
          scratchFluxH[iL] = scratchFluxH[iL]! - fluxOut.fh;
          scratchFluxH[iR] = scratchFluxH[iR]! + fluxOut.fh;
          scratchFluxQx[iL] = scratchFluxQx[iL]! + Math.fround(-fluxOut.fqn + fluxOut.srcL);
          scratchFluxQx[iR] = scratchFluxQx[iR]! + Math.fround(fluxOut.fqn + fluxOut.srcR);
          scratchFluxQy[iL] = scratchFluxQy[iL]! - fluxOut.fqt;
          scratchFluxQy[iR] = scratchFluxQy[iR]! + fluxOut.fqt;
        }
      }

      for (let fy = fyStart; fy < y1; fy++) {
        const rowN = (fy - 1) * nx;
        const rowS = fy * nx;
        const bRow = barrierYIndex(nx, 0, fy);
        for (let x = x0; x < x1; x++) {
          const iN = rowN + x;
          const iS = rowS + x;
          const hN = h[iN]!;
          const hS = h[iS]!;
          if (hN <= 0 && hS <= 0) continue;
          computeAudusseHllFaceFlux(
            z[iN]!, hN, qy[iN]!, qx[iN]!,
            z[iS]!, hS, qy[iS]!, qx[iS]!,
            barrierY[bRow + x]!,
            fluxOut,
          );
          scratchFluxH[iN] = scratchFluxH[iN]! - fluxOut.fh;
          scratchFluxH[iS] = scratchFluxH[iS]! + fluxOut.fh;
          scratchFluxQy[iN] = scratchFluxQy[iN]! + Math.fround(-fluxOut.fqn + fluxOut.srcL);
          scratchFluxQy[iS] = scratchFluxQy[iS]! + Math.fround(fluxOut.fqn + fluxOut.srcR);
          scratchFluxQx[iN] = scratchFluxQx[iN]! - fluxOut.fqt;
          scratchFluxQx[iS] = scratchFluxQx[iS]! + fluxOut.fqt;
        }
      }
    }
  }
}

function applyConservativeUpdateActiveTiles(
  arena: SimStateArena,
  dt: number,
  hCarry?: Float32Array,
  hPrev?: Float32Array,
): number {
  const { nx, ny, dx } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const dtOverDx = dt / dx;
  const { activeTiles, h, qx, qy, scratchFluxH, scratchFluxQx, scratchFluxQy } = arena;
  const useCarry = hCarry !== undefined && hPrev !== undefined;
  let clampedNegDepthSum = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty << 4;
    for (let tx = 0; tx < tilesX; tx++) {
      if (activeTiles[ty * tilesX + tx] === TILE_INACTIVE) continue;
      const x0 = tx << 4;
      for (let ly = 0; ly < TILE_SIZE; ly++) {
        const row = (y0 + ly) * nx + x0;
        for (let lx = 0; lx < TILE_SIZE; lx++) {
          const idx = row + lx;
          const hCur = h[idx]!;
          const carry = useCarry && hCur === hPrev[idx]! ? hCarry[idx]! : 0;
          const exactH = hCur + carry + dtOverDx * scratchFluxH[idx]!;
          if (exactH <= 0) {
            if (exactH < 0) clampedNegDepthSum -= exactH;
            h[idx] = 0;
            if (useCarry) { hPrev[idx] = 0; hCarry[idx] = 0; }
            qx[idx] = 0;
            qy[idx] = 0;
          } else {
            const hNext = Math.fround(exactH);
            h[idx] = hNext;
            if (useCarry) { hPrev[idx] = hNext; hCarry[idx] = exactH - hNext; }
            qx[idx] = qx[idx]! + dtOverDx * scratchFluxQx[idx]!;
            qy[idx] = qy[idx]! + dtOverDx * scratchFluxQy[idx]!;
          }
        }
      }
    }
  }
  return clampedNegDepthSum * dx * dx;
}

/** Executes one explicit well-balanced 2D SWE step using 16x16 active-tile skipping. */
export function stepSwe(
  arena: SimStateArena,
  boundaries: CompiledBoundaries,
  dtMax: number,
  options: StepSweOptions = {},
): StepSweDetails {
  if (!Number.isFinite(dtMax) || dtMax <= 0) return EMPTY_STEP;
  const simTimeSec = options.simTimeSec ?? 0;

  if (!options.skipTileRebuild) {
    rebuildActiveTiles(arena, { wetEps: 0, halo: 'cardinal', forceAllActive: options.forceAllTiles });
    if (!options.forceAllTiles) activateBoundaryTiles(arena, boundaries, simTimeSec);
  }
  const activeTileCount = countActiveTiles(arena.activeTiles);
  if (activeTileCount === 0) return { ...EMPTY_STEP, dtUsed: dtMax };

  const boundaryWaveSpeed = computeBoundaryMaxWaveSpeed(arena, boundaries, simTimeSec);
  const { dt } = computeCflTimestep(arena, dtMax, boundaryWaveSpeed, { cfl: options.cfl, dtMin: options.dtMin });
  if (dt <= 0) return { ...EMPTY_STEP, activeTileCount };

  const fluxOut = options.fluxOut ?? createFaceFluxOut();
  clearActiveTileScratch(arena);
  accumulateInteriorFluxes(arena, fluxOut);
  const massFlux = applyBoundaryFluxes(arena, boundaries, simTimeSec, dt, fluxOut, options.ledger);
  const clampedNegativeDepthM3 = applyConservativeUpdateActiveTiles(arena, dt, options.hCarry, options.hPrev);
  const maxVel = applyManningFrictionActiveTiles(arena, dt);

  return {
    dtUsed: dt, maxVel, inflowM3: massFlux.inflowM3, outflowM3: massFlux.outflowM3, activeTileCount, clampedNegativeDepthM3,
  };
}

/** Canonical headless CPU TypeScript implementation of ComputeBackend. */
export class CpuTsBackend implements ComputeBackend {
  readonly id = 'cpu-ts' as const;
  private readonly cfl?: number;
  private readonly dtMin?: number;
  private readonly forceAllTiles?: boolean;
  private readonly fluxOut: FaceFluxOut = createFaceFluxOut();
  private compiledBoundaries: CompiledBoundaries | null = null;
  private hCarry: Float32Array | null = null;
  private hPrev: Float32Array | null = null;
  private ownsCarry = true;
  private ledger: MassBalanceLedger | null;
  private simTimeSec = 0;
  private skipNextTileRebuild = false;
  private lastStep: StepSweDetails = EMPTY_STEP;

  constructor(options: CpuTsBackendOptions = {}) {
    this.cfl = options.cfl;
    this.dtMin = options.dtMin;
    this.forceAllTiles = options.forceAllTiles;
    this.ledger = options.ledger ?? null;
  }

  init(arena: SimStateArena, boundaries: readonly BoundarySpec[]): void {
    this.compiledBoundaries = compileBoundaries(arena.config, boundaries);
    if (this.ownsCarry || !this.hCarry || !this.hPrev || this.hCarry.length !== arena.cellCount) {
      this.ownsCarry = true;
      if (!this.hCarry || this.hCarry.length !== arena.cellCount) {
        this.hCarry = new Float32Array(arena.cellCount);
        this.hPrev = new Float32Array(arena.cellCount);
      } else {
        this.hCarry.fill(0);
      }
      this.hPrev!.set(arena.h);
    }
    this.simTimeSec = 0;
    this.lastStep = EMPTY_STEP;
    rebuildActiveTiles(arena, { wetEps: 0, halo: 'cardinal', forceAllActive: this.forceAllTiles });
    if (!this.forceAllTiles) activateBoundaryTiles(arena, this.compiledBoundaries, 0);
  }

  attachMassLedger(ledger: MassBalanceLedger | null): void { this.ledger = ledger; }

  /** Shares external Kahan depth carry buffers (e.g. SimEngine.subsurfaceCarry) to avoid carry invalidation. */
  attachDepthCarry(hCarry: Float32Array | null, hPrev: Float32Array | null): void {
    if (hCarry === null && hPrev === null) {
      this.ownsCarry = true;
      this.hCarry = null;
      this.hPrev = null;
      return;
    }
    if (!hCarry || !hPrev || hCarry.length !== hPrev.length) {
      throw new RangeError('hCarry and hPrev must both be provided with matching lengths.');
    }
    if (this.compiledBoundaries && hCarry.length !== this.compiledBoundaries.nx * this.compiledBoundaries.ny) {
      throw new RangeError('Attached depth carry length does not match initialized arena cellCount.');
    }
    this.hCarry = hCarry;
    this.hPrev = hPrev;
    this.ownsCarry = false;
  }

  getSimTimeSec(): number { return this.simTimeSec; }
  getLastStepDetails(): StepSweDetails { return this.lastStep; }

  setSimTimeSec(tSec: number): void {
    if (!Number.isFinite(tSec) || tSec < 0) throw new RangeError(`simTimeSec must be >= 0, got ${tSec}.`);
    this.simTimeSec = tSec;
  }

  /** Marks activeTiles as already rebuilt for the next stepSwe() call (avoids duplicate full-grid scan). */
  markTilesPrebuilt(): void { this.skipNextTileRebuild = true; }

  stepSwe(arena: SimStateArena, dtMax: number): SweStepResult {
    if (!this.compiledBoundaries) throw new Error('CpuTsBackend.init() must be called before stepSwe().');
    if (arena.config.nx !== this.compiledBoundaries.nx || arena.config.ny !== this.compiledBoundaries.ny) {
      throw new RangeError('Arena dimensions do not match initialized boundaries.');
    }
    const skipTileRebuild = this.skipNextTileRebuild;
    this.skipNextTileRebuild = false;
    const details = stepSwe(arena, this.compiledBoundaries, dtMax, {
      simTimeSec: this.simTimeSec,
      cfl: this.cfl,
      dtMin: this.dtMin,
      ledger: this.ledger,
      forceAllTiles: this.forceAllTiles,
      fluxOut: this.fluxOut,
      hCarry: this.hCarry ?? undefined,
      hPrev: this.hPrev ?? undefined,
      skipTileRebuild,
    });
    this.simTimeSec += details.dtUsed;
    this.lastStep = details;
    return { dtUsed: details.dtUsed, maxVel: details.maxVel };
  }

  dispose(): void {
    this.compiledBoundaries = null;
    this.hCarry = null;
    this.hPrev = null;
    this.ownsCarry = true;
    this.ledger = null;
    this.simTimeSec = 0;
  }
}

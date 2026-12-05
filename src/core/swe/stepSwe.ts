import { type BoundarySpec, type ComputeBackend, type ComputeBackendId, type SweStepResult } from '../engine/computeBackend';
import {
  activateBoundaryTiles,
  applyBoundaryFluxes,
  compileBoundaries,
  computeBoundaryMaxWaveSpeed,
  type CompiledBoundaries,
} from '../hydro/boundaries';
import { recordMassFluxes, type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { drainDomainOutfall } from '../state/domainMask';
import { countActiveTiles, rebuildActiveTiles, type WetTileScanner } from '../state/tileMask';
import { type HydroKernels } from '../engine/hydroKernels';
import { finalizeCflTimestep, type CflScanOut } from './friction';
import { createFaceFluxOut, type FaceFluxOut } from './hllFlux';
import { JS_SWE_KERNELS, type SweKernels } from './sweKernelsJs';

export { JS_SWE_KERNELS, type SweKernels };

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
  /** O(N) kernel implementation (default: canonical TypeScript reference kernels). */
  readonly kernels?: SweKernels;
  /** Optional reusable CFL scan output (avoids one small allocation per step). */
  readonly cflScanOut?: CflScanOut;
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

/** Executes one explicit well-balanced 2D SWE step using 16x16 active-tile skipping. */
export function stepSwe(
  arena: SimStateArena,
  boundaries: CompiledBoundaries,
  dtMax: number,
  options: StepSweOptions = {},
): StepSweDetails {
  if (!Number.isFinite(dtMax) || dtMax <= 0) return EMPTY_STEP;
  const simTimeSec = options.simTimeSec ?? 0;

  const kernels = options.kernels ?? JS_SWE_KERNELS;
  if (!options.skipTileRebuild) {
    rebuildActiveTiles(arena, {
      wetEps: 0, halo: 'cardinal', forceAllActive: options.forceAllTiles, wetScanner: kernels.wetScanner,
    });
    if (!options.forceAllTiles) activateBoundaryTiles(arena, boundaries, simTimeSec);
  }
  const activeTileCount = countActiveTiles(arena.activeTiles);
  if (activeTileCount === 0) return { ...EMPTY_STEP, dtUsed: dtMax };

  const boundaryWaveSpeed = computeBoundaryMaxWaveSpeed(arena, boundaries, simTimeSec);
  const scan = options.cflScanOut ?? { maxWaveSpeed: 0, maxVelSq: 0 };
  kernels.cflScan(arena, boundaryWaveSpeed > 0 ? boundaryWaveSpeed : 0, scan);
  const { dt } = finalizeCflTimestep(scan, dtMax, arena.config.dx, { cfl: options.cfl, dtMin: options.dtMin });
  if (dt <= 0) return { ...EMPTY_STEP, activeTileCount };

  const fluxOut = options.fluxOut ?? createFaceFluxOut();
  kernels.clearScratch(arena);
  kernels.accumulateFluxes(arena, fluxOut);
  const massFlux = applyBoundaryFluxes(arena, boundaries, simTimeSec, dt, fluxOut, options.ledger);
  const clampedNegativeDepthM3 = kernels.conservativeUpdate(arena, dt, options.hCarry, options.hPrev);
  const maxVel = kernels.friction(arena, dt);
  // Map shape with an open outline (Session 25.1): water that crossed the outline leaves the model here.
  const edgeOutM3 = drainDomainOutfall(arena, options.hCarry, options.hPrev);
  if (edgeOutM3 > 0 && options.ledger) recordMassFluxes(options.ledger, { outflowM3: edgeOutM3 });

  return {
    dtUsed: dt, maxVel, inflowM3: massFlux.inflowM3, outflowM3: massFlux.outflowM3 + edgeOutM3, activeTileCount,
    clampedNegativeDepthM3,
  };
}

/**
 * Tiled explicit SWE backend: shared orchestration (tiles, CFL, boundaries, ledger, Kahan carry)
 * parameterised by a bit-exact `SweKernels` implementation.
 */
export class TiledSweBackend implements ComputeBackend {
  readonly id: ComputeBackendId;
  protected kernels: SweKernels;
  private readonly cflScanOut: CflScanOut = { maxWaveSpeed: 0, maxVelSq: 0 };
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

  constructor(id: ComputeBackendId, kernels: SweKernels, options: CpuTsBackendOptions = {}) {
    this.id = id;
    this.kernels = kernels;
    this.cfl = options.cfl;
    this.dtMin = options.dtMin;
    this.forceAllTiles = options.forceAllTiles;
    this.ledger = options.ledger ?? null;
  }

  init(arena: SimStateArena, boundaries: readonly BoundarySpec[]): void {
    this.compiledBoundaries = compileBoundaries(arena.config, boundaries, arena.domain.state?.mask);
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
    rebuildActiveTiles(arena, {
      wetEps: 0, halo: 'cardinal', forceAllActive: this.forceAllTiles, wetScanner: this.kernels.wetScanner,
    });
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
    if (!this.compiledBoundaries) throw new Error(`${this.id} backend: init() must be called before stepSwe().`);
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
      kernels: this.kernels,
      cflScanOut: this.cflScanOut,
    });
    this.simTimeSec += details.dtUsed;
    this.lastStep = details;
    return { dtUsed: details.dtUsed, maxVel: details.maxVel };
  }

  /** Accelerated wet-tile scan of this backend's kernels (used by SimEngine's step planner). */
  getWetTileScanner(): WetTileScanner | undefined { return this.kernels.wetScanner; }
  getHydroKernels(): HydroKernels | undefined { return this.kernels.hydro; }

  dispose(): void {
    this.compiledBoundaries = null;
    this.hCarry = null;
    this.hPrev = null;
    this.ownsCarry = true;
    this.ledger = null;
    this.simTimeSec = 0;
  }
}

/** Canonical headless CPU TypeScript implementation of ComputeBackend (the bit-exact reference). */
export class CpuTsBackend extends TiledSweBackend {
  constructor(options: CpuTsBackendOptions = {}) {
    super('cpu-ts', JS_SWE_KERNELS, options);
  }
}

import { type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { type WetTileScanner } from '../state/tileMask';
import { type HydroKernels } from './hydroKernels';

/** 'wasm' = bit-exact scalar WebAssembly kernels (Session 25); 'wasm-simd'/'webgpu-swe' remain reserved. */
export type ComputeBackendId = 'cpu-ts' | 'wasm' | 'wasm-simd' | 'webgpu-swe';

export type BoundarySide = 'N' | 'S' | 'E' | 'W';

export type BoundaryType = 'open' | 'free_outfall' | 'wall' | 'inflow' | 'fixed_stage';

export interface TimeSeriesPoint {
  readonly tSec: number;
  readonly value: number;
}

export interface BoundarySpec {
  readonly side: BoundarySide;
  readonly rangeStart: number;
  readonly rangeEnd: number;
  readonly type: BoundaryType;
  /** Discharge Q [m^3/s] for 'inflow' or stage eta [m] for 'fixed_stage'. */
  readonly series?: ReadonlyArray<TimeSeriesPoint>;
  /**
   * Optional (Session 25.3, `'inflow'` only, needs a map shape): map cells `y * nx + x` whose `side` face is the map
   * wall; the river then enters there instead of on the rectangle edge (`rangeStart`/`rangeEnd` are ignored).
   */
  readonly wallCells?: readonly number[];
  /** Optional (Session 25.3): how an online-map river value was estimated. Ignored by the engine; lets the UI redo `series` when the rain changes. */
  readonly estimate?: BoundaryEstimate;
}

/** Inputs of an estimated river inflow (SCS-CN + unit hydrograph) or downstream rating stage. */
export type BoundaryEstimate =
  | { readonly kind: 'inflow'; readonly areaKm2: number; readonly reliefM: number; readonly cn: number; readonly manualPeakM3s?: number }
  | { readonly kind: 'rating'; readonly bedZ: number; readonly slope: number; readonly mapAreaKm2: number; readonly mapReliefM: number; readonly cn: number };

export interface SweStepResult {
  readonly dtUsed: number;
  readonly maxVel: number;
  readonly inflowM3?: number;
  readonly outflowM3?: number;
}

export interface SweMassFluxSummary {
  readonly inflowM3: number;
  readonly outflowM3: number;
}

/**
 * Pluggable shallow-water compute backend contract.
 * Canonical implementation is 'cpu-ts'; 'wasm' (bit-exact WebAssembly kernels) plugs in since Session 25.
 */
export interface ComputeBackend {
  readonly id: ComputeBackendId;
  init(arena: SimStateArena, boundaries: readonly BoundarySpec[]): void;
  stepSwe(arena: SimStateArena, dtMax: number): SweStepResult;
  getLastStepDetails?(): SweMassFluxSummary;
  attachDepthCarry?(hCarry: Float32Array | null, hPrev: Float32Array | null): void;
  setSimTimeSec?(tSec: number): void;
  /** Lets the backend book boundary in/outflow directly into the engine's Float64 mass ledger. */
  attachMassLedger?(ledger: MassBalanceLedger | null): void;
  /** Signals that activeTiles were already rebuilt for the next stepSwe() call. */
  markTilesPrebuilt?(): void;
  /** Optional accelerated wet-tile scan the engine's step planner may use (must match the TS scan exactly). */
  getWetTileScanner?(): WetTileScanner | undefined;
  /** Optional accelerated rain/interception + snow pre-scan loops (Session 27; must match the TS loops exactly). */
  getHydroKernels?(): HydroKernels | undefined;
  dispose?(): void;
}

export type ComputeBackendFactory = () => ComputeBackend;

export function isValidSweStepResult(result: SweStepResult, dtMax: number): boolean {
  return (
    Number.isFinite(result.dtUsed) &&
    result.dtUsed >= 0 &&
    result.dtUsed <= dtMax + 1e-12 &&
    Number.isFinite(result.maxVel) &&
    result.maxVel >= 0
  );
}

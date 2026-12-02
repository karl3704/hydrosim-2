import { type SimStateArena } from '../state/arena';

export type ComputeBackendId = 'cpu-ts' | 'wasm-simd' | 'webgpu-swe';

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
}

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
 * Canonical v1 implementation is 'cpu-ts'; WASM SIMD and WebGPU plug into this interface.
 */
export interface ComputeBackend {
  readonly id: ComputeBackendId;
  init(arena: SimStateArena, boundaries: readonly BoundarySpec[]): void;
  stepSwe(arena: SimStateArena, dtMax: number): SweStepResult;
  getLastStepDetails?(): SweMassFluxSummary;
  attachDepthCarry?(hCarry: Float32Array | null, hPrev: Float32Array | null): void;
  setSimTimeSec?(tSec: number): void;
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

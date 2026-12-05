import { type SimStateArena } from '../state/arena';
import { type DiffusivityEstimate, type LateralFlowParams, type LateralFlowWorkspace } from './darcyFlux';
import { type SubsurfaceCarryState } from './infiltration';

/**
 * Contract for the accelerated lateral-flow loops (Session 27.1, WebAssembly port in `engine/wasm/lateralKernelWasm.ts`). It must reproduce
 * its TypeScript reference bit for bit — every stored value, every Float64 sum in the same order, the same tile
 * wake-ups — and decline (null / false, touching nothing) when it cannot run on these arrays.
 */

export interface LateralSubstepSums {
  lateralDepth: number;
  upwardDepth: number;
  exfilDepth: number;
}

/** Bound to one arena + workspace + carry for the duration of one `stepLateralFlow` call. */
export interface LateralFlowRunner {
  /** Reference: `estimateActiveDiffusivity` (`darcyFlux.ts`). */
  estimate(params: LateralFlowParams, out: DiffusivityEstimate): void;
  /** Reference: `runSingleLateralSubstep` incl. the upward cascade (`lateralFlow.ts`). */
  substep(params: LateralFlowParams, dtOverDx: number, activateTiles: boolean, out: LateralSubstepSums): void;
}

export type LateralFlowKernel = (
  arena: SimStateArena, ws: LateralFlowWorkspace, carry: SubsurfaceCarryState,
) => LateralFlowRunner | null;

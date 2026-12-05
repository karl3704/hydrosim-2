import { type LateralFlowKernel } from '../subsurface/soilKernels';
import { type SnowPresenceScanner } from '../v2/snowPresence';
import { type RainInterceptionKernel } from '../vegetation/rainKernel';

/**
 * Optional accelerated hydrology loops a compute backend may offer the engine (Session 27). Each must
 * reproduce its TypeScript reference bit for bit and decline (false / null) when it cannot run; the engine
 * then uses the TypeScript loop, so results never depend on which path ran.
 */
export interface HydroKernels {
  /** Rain + canopy interception, reference `rainInterceptionCarryJs`. */
  readonly rainInterception?: RainInterceptionKernel;
  /** `stepSnow` pre-scan, reference `snowPresenceJs`. */
  readonly snowPresence?: SnowPresenceScanner;
  /** Session 27.1: lateral Darcy/Dupuit estimate + substep, reference `stepLateralFlow`'s TypeScript loops. */
  readonly lateralFlow?: LateralFlowKernel;
}

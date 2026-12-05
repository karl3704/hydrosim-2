import { createMassBalanceLedgerFromArena, reconcileArenaMassBalance } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIALS } from '../state/soilProfiles';
import { markCellActive } from '../state/tileMask';
import {
  createSubsurfaceCarryState,
  resetSubsurfaceCarryState,
  validateCarryState,
  type SubsurfaceCarryState,
} from './infiltration';
import { createLateralFlowWorkspace, stepLateralFlow } from './lateralFlow';
import { stepPercolation } from './percolation';

export interface WaterTableInitSpec {
  readonly enabled: boolean;
  /** Target water-table depth below smooth hillslope topography [m] (>= 0). */
  readonly depthBelowSurfaceM: number;
}

export type VadoseInitMode = 'field_capacity' | 'capillary_transition' | 'preserve';

export interface WaterTableInitOptions {
  /** Screened-Poisson smoothing length L [m] bridging incised valleys (default max(8*dx, 20)). */
  readonly smoothingLengthM?: number;
  /** Maximum projected SOR iterations for water-table surface solve (default 160). */
  readonly maxIterations?: number;
  /** Convergence tolerance [m] on max nodal head change (default 1e-4). */
  readonly convergenceTolM?: number;
  /** Moisture assignment above water table (default 'field_capacity' for zero drainage shock). */
  readonly vadoseMode?: VadoseInitMode;
  /** Optional cap [m] to seed initial channel depth h where smooth water table rises above bed (default 0). */
  readonly seedRiverDepthM?: number;
  /** Optional pre-sim coupled lateral+percolation equilibration steps (default 0). */
  readonly spinUpSteps?: number;
  /** Timestep [s] for each pre-sim spin-up step (default 10). */
  readonly spinUpDtSec?: number;
  /** Optional SubsurfaceCarryState to synchronize after initialization. */
  readonly carry?: SubsurfaceCarryState | null;
}

export interface WaterTableSurfaceResult {
  readonly waterTableZ: Float64Array;
  readonly iterationsUsed: number;
  readonly maxResidualM: number;
  readonly minWaterTableM: number;
  readonly maxWaterTableM: number;
  readonly intersectingCellCount: number;
}

export interface WaterTableInitResult extends WaterTableSurfaceResult {
  readonly applied: boolean;
  readonly seededSurfaceVolumeM3: number;
  readonly spinUpMassRelativeError: number;
}

interface ResolvedInitOptions {
  readonly smoothingLengthM: number;
  readonly maxIterations: number;
  readonly convergenceTolM: number;
  readonly vadoseMode: VadoseInitMode;
  readonly seedRiverDepthM: number;
  readonly spinUpSteps: number;
  readonly spinUpDtSec: number;
}

function resolveInitOptions(arena: SimStateArena, opts?: WaterTableInitOptions): ResolvedInitOptions {
  const r: ResolvedInitOptions = {
    smoothingLengthM: opts?.smoothingLengthM ?? Math.max(8 * arena.config.dx, 20),
    maxIterations: opts?.maxIterations ?? 160,
    convergenceTolM: opts?.convergenceTolM ?? 1e-4,
    vadoseMode: opts?.vadoseMode ?? 'field_capacity',
    seedRiverDepthM: opts?.seedRiverDepthM ?? 0,
    spinUpSteps: opts?.spinUpSteps ?? 0,
    spinUpDtSec: opts?.spinUpDtSec ?? 10,
  };
  if (!Number.isFinite(r.smoothingLengthM) || r.smoothingLengthM < 0) throw new RangeError(`Invalid smoothingLengthM: ${r.smoothingLengthM}.`);
  if (!Number.isInteger(r.maxIterations) || r.maxIterations < 0) throw new RangeError(`Invalid maxIterations: ${r.maxIterations}.`);
  if (!Number.isFinite(r.convergenceTolM) || r.convergenceTolM <= 0) throw new RangeError(`Invalid convergenceTolM: ${r.convergenceTolM}.`);
  if (!Number.isFinite(r.seedRiverDepthM) || r.seedRiverDepthM < 0) throw new RangeError(`Invalid seedRiverDepthM: ${r.seedRiverDepthM}.`);
  if (!Number.isInteger(r.spinUpSteps) || r.spinUpSteps < 0) throw new RangeError(`Invalid spinUpSteps: ${r.spinUpSteps}.`);
  if (!Number.isFinite(r.spinUpDtSec) || r.spinUpDtSec <= 0) throw new RangeError(`Invalid spinUpDtSec: ${r.spinUpDtSec}.`);
  return r;
}

/**
 * Solves screened-Poisson seepage-face obstacle problem via projected Gauss-Seidel SOR:
 *   z_wt - L^2 * laplacian(z_wt) = z - depthBelowSurfaceM,  z_wt <= z_cap
 */
export function computeEquilibriumWaterTable(
  arena: SimStateArena,
  depthBelowSurfaceM: number,
  options: Pick<WaterTableInitOptions, 'smoothingLengthM' | 'maxIterations' | 'convergenceTolM' | 'seedRiverDepthM'> = {},
): WaterTableSurfaceResult {
  if (!Number.isFinite(depthBelowSurfaceM) || depthBelowSurfaceM < 0) {
    throw new RangeError(`depthBelowSurfaceM must be finite and >= 0, got ${depthBelowSurfaceM}.`);
  }
  const opts = resolveInitOptions(arena, options);
  const { nx, ny, dx } = arena.config;
  const { cellCount, z, h } = arena;
  const wt = new Float64Array(cellCount);
  const cap = new Float64Array(cellCount);

  for (let i = 0; i < cellCount; i++) {
    const zi = z[i] ?? 0;
    cap[i] = zi + Math.max(Math.max(0, h[i] ?? 0), opts.seedRiverDepthM);
    wt[i] = Math.min(cap[i]!, zi - depthBelowSurfaceM);
  }

  const ratio = opts.smoothingLengthM / dx;
  const alpha = ratio * ratio;
  const omega = alpha >= 4 ? 1.65 : 1.0;
  let iterationsUsed = 0;
  let maxResidualM = 0;

  if (alpha > 0 && opts.maxIterations > 0) {
    for (let iter = 0; iter < opts.maxIterations; iter++) {
      let maxDiff = 0;
      for (let y = 0; y < ny; y++) {
        const row = y * nx;
        const hasUp = y > 0;
        const hasDown = y < ny - 1;
        for (let x = 0; x < nx; x++) {
          const i = row + x;
          let sumN = 0;
          let deg = 0;
          if (x > 0) { sumN += wt[i - 1]!; deg++; }
          if (x < nx - 1) { sumN += wt[i + 1]!; deg++; }
          if (hasUp) { sumN += wt[i - nx]!; deg++; }
          if (hasDown) { sumN += wt[i + nx]!; deg++; }
          const gs = ((z[i] ?? 0) - depthBelowSurfaceM + alpha * sumN) / (1 + alpha * deg);
          const prev = wt[i]!;
          const next = Math.min(cap[i]!, prev + omega * (gs - prev));
          wt[i] = next;
          const diff = Math.abs(next - prev);
          if (diff > maxDiff) maxDiff = diff;
        }
      }
      iterationsUsed = iter + 1;
      maxResidualM = maxDiff;
      if (maxDiff <= opts.convergenceTolM) break;
    }
  }

  let minWaterTableM = Number.POSITIVE_INFINITY;
  let maxWaterTableM = Number.NEGATIVE_INFINITY;
  let intersectingCellCount = 0;
  for (let i = 0; i < cellCount; i++) {
    const w = wt[i]!;
    if (w < minWaterTableM) minWaterTableM = w;
    if (w > maxWaterTableM) maxWaterTableM = w;
    if (w >= (z[i] ?? 0) - 1e-5) intersectingCellCount++;
  }
  return { waterTableZ: wt, iterationsUsed, maxResidualM, minWaterTableM, maxWaterTableM, intersectingCellCount };
}

/**
 * Initializes soil moisture (layerTheta) and optional river seeding to a smooth phreatic
 * water-table equilibrium, optionally running conservative lateral+vertical spin-up steps.
 */
export function initializeWaterTable(
  arena: SimStateArena,
  spec: WaterTableInitSpec,
  options: WaterTableInitOptions = {},
): WaterTableInitResult {
  if (!Number.isFinite(spec.depthBelowSurfaceM) || spec.depthBelowSurfaceM < 0) {
    throw new RangeError(`depthBelowSurfaceM must be finite and >= 0, got ${spec.depthBelowSurfaceM}.`);
  }
  const opts = resolveInitOptions(arena, options);
  const carry = options.carry ?? null;
  if (carry) validateCarryState(carry, arena);
  if (!spec.enabled) {
    return {
      applied: false, waterTableZ: new Float64Array(0), iterationsUsed: 0, maxResidualM: 0,
      minWaterTableM: 0, maxWaterTableM: 0, intersectingCellCount: 0,
      seededSurfaceVolumeM3: 0, spinUpMassRelativeError: 0,
    };
  }

  const surface = computeEquilibriumWaterTable(arena, spec.depthBelowSurfaceM, opts);
  const { nx, dx, nLayers } = arena.config;
  const { cellCount, z, h, layerDz, layerPorosity, layerTheta, layerMatId } = arena;
  const wt = surface.waterTableZ;
  let seededDepthSum = 0;

  for (let i = 0; i < cellCount; i++) {
    const zi = z[i] ?? 0;
    const zWt = wt[i]!;
    if (opts.seedRiverDepthM > 0 && zWt > zi) {
      const hCur = Math.max(0, h[i] ?? 0);
      const targetH = Math.min(opts.seedRiverDepthM, zWt - zi);
      if (targetH > hCur) {
        h[i] = Math.fround(targetH);
        seededDepthSum += h[i]! - hCur;
        markCellActive(arena, i % nx, (i / nx) | 0, 'cardinal');
      }
    }

    let zTop = zi;
    for (let k = 0; k < nLayers; k++) {
      const idx = k * cellCount + i;
      const dz = layerDz[idx] ?? 0;
      const phi = layerPorosity[idx] ?? 0;
      if (dz <= 0 || phi <= 0) continue;
      const zBottom = zTop - dz;
      const mat = SOIL_MATERIALS[layerMatId[idx] ?? 0];
      const thetaR = mat ? Math.min(mat.residualTheta, phi) : 0;
      const thetaFc = mat ? Math.max(thetaR, Math.min(phi, Math.fround(mat.fieldCapacity))) : phi;

      let theta: number;
      if (zWt >= zTop) {
        theta = phi;
      } else if (zWt <= zBottom) {
        if (opts.vadoseMode === 'preserve') {
          theta = Math.max(0, Math.min(phi, layerTheta[idx] ?? thetaFc));
        } else if (opts.vadoseMode === 'capillary_transition') {
          const dist = zBottom + 0.5 * dz - zWt;
          theta = thetaFc + Math.exp(-dist / Math.max(mat?.suctionHeadM ?? 0.05, 0.05)) * (phi - thetaFc);
        } else {
          theta = thetaFc;
        }
      } else {
        theta = thetaFc + ((zWt - zBottom) / dz) * (phi - thetaFc);
      }
      layerTheta[idx] = Math.fround(theta);
      zTop = zBottom;
    }
  }

  let spinUpMassRelativeError = 0;
  if (opts.spinUpSteps > 0) {
    const spinCarry = carry ?? createSubsurfaceCarryState(arena, { heap: true });
    resetSubsurfaceCarryState(spinCarry, arena);
    const ledger = createMassBalanceLedgerFromArena(arena);
    const ws = createLateralFlowWorkspace(arena, { heap: true });
    for (let s = 0; s < opts.spinUpSteps; s++) {
      stepLateralFlow(arena, opts.spinUpDtSec, { carry: spinCarry, workspace: ws });
      stepPercolation(arena, opts.spinUpDtSec, { carry: spinCarry });
    }
    reconcileArenaMassBalance(ledger, arena);
    spinUpMassRelativeError = ledger.relativeError;
  } else if (carry) {
    resetSubsurfaceCarryState(carry, arena);
  }

  return { applied: true, ...surface, seededSurfaceVolumeM3: seededDepthSum * dx * dx, spinUpMassRelativeError };
}

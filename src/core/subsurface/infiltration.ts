import { reconcileArenaMassBalance, type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIALS } from '../state/soilProfiles';
import { VEGETATION_SPECS } from '../state/vegetationSpecs';
import { soilFieldF32 } from './soilFields';

export interface InfiltrationParams {
  /** Minimum cumulative infiltration floor F_min [m] preventing division by zero at t = 0. */
  readonly minCumInfilM: number;
  /** Effective saturation threshold S_e below which dry-crust hydrophobicity throttles entry. */
  readonly crustThresholdSe: number;
  /** Minimum crust conductivity multiplier f_crust at bone-dry state (Se = 0), in (0, 1]. */
  readonly minCrustFactor: number;
  /** Maximum mature-root macropore conductivity multiplier f_root >= 1. */
  readonly maxRootFactor: number;
  /** Exponential e-folding age [years] for root macropore development. */
  readonly rootMaturityYears: number;
}

export const DEFAULT_INFILTRATION_PARAMS: InfiltrationParams = Object.freeze({
  minCumInfilM: 0.005,
  crustThresholdSe: 0.25,
  minCrustFactor: 0.15,
  maxRootFactor: 4.0,
  rootMaturityYears: 10.0,
});

/** Optional Kahan carry buffers eliminating long-run Float32 trickle mass drift. */
export interface SubsurfaceCarryState {
  readonly cellCount: number;
  readonly nLayers: number;
  readonly hCarry: Float32Array;
  readonly hPrev: Float32Array;
  readonly thetaCarry: Float32Array;
  readonly thetaPrev: Float32Array;
}

export interface StepInfiltrationOptions {
  readonly params?: Partial<InfiltrationParams>;
  readonly ledger?: MassBalanceLedger | null;
  readonly carry?: SubsurfaceCarryState | null;
}

export interface InfiltrationStepResult {
  readonly infiltratedVolumeM3: number;
  readonly maxInfiltrationRateMs: number;
  readonly infiltratingCellCount: number;
  readonly crustLimitedCellCount: number;
  readonly hortonianExcessCellCount: number;
}

const EMPTY_INFIL_RESULT: InfiltrationStepResult = {
  infiltratedVolumeM3: 0,
  maxInfiltrationRateMs: 0,
  infiltratingCellCount: 0,
  crustLimitedCellCount: 0,
  hortonianExcessCellCount: 0,
};

/**
 * Carry buffers for `arena`. Depth carries are read by the SWE kernels, so they live next to the arena's SWE
 * fields; moisture carries next to the soil fields (Session 27.1). `heap: true` keeps every buffer on the heap
 * (temporary carries, e.g. a water-table spin-up, must not use up the backend's fixed memory).
 */
export function createSubsurfaceCarryState(arena: SimStateArena, opts: { readonly heap?: boolean } = {}): SubsurfaceCarryState {
  const layerCells = arena.config.nLayers * arena.cellCount;
  const alloc = opts.heap === true ? undefined : arena.sweAllocator;
  const f32Layers = (): Float32Array => (opts.heap === true ? new Float32Array(layerCells) : soilFieldF32(arena, layerCells));
  const hPrev = alloc ? alloc.float32(arena.cellCount) : new Float32Array(arena.cellCount);
  const thetaPrev = f32Layers();
  hPrev.set(arena.h);
  thetaPrev.set(arena.layerTheta);
  return {
    cellCount: arena.cellCount,
    nLayers: arena.config.nLayers,
    hCarry: alloc ? alloc.float32(arena.cellCount) : new Float32Array(arena.cellCount),
    hPrev,
    thetaCarry: f32Layers(),
    thetaPrev,
  };
}

export function resetSubsurfaceCarryState(carry: SubsurfaceCarryState, arena: SimStateArena): void {
  validateCarryState(carry, arena);
  carry.hCarry.fill(0);
  carry.thetaCarry.fill(0);
  carry.hPrev.set(arena.h);
  carry.thetaPrev.set(arena.layerTheta);
}

export function validateCarryState(carry: SubsurfaceCarryState, arena: SimStateArena): void {
  const expectedLayerCells = arena.config.nLayers * arena.cellCount;
  if (
    carry.cellCount !== arena.cellCount ||
    carry.nLayers !== arena.config.nLayers ||
    carry.hCarry.length !== arena.cellCount ||
    carry.hPrev.length !== arena.cellCount ||
    carry.thetaCarry.length !== expectedLayerCells ||
    carry.thetaPrev.length !== expectedLayerCells
  ) {
    throw new RangeError('SubsurfaceCarryState dimensions do not match SimStateArena.');
  }
}

function resolveInfiltrationParams(override?: Partial<InfiltrationParams>): InfiltrationParams {
  if (!override) return DEFAULT_INFILTRATION_PARAMS;
  const p: InfiltrationParams = {
    minCumInfilM: override.minCumInfilM ?? DEFAULT_INFILTRATION_PARAMS.minCumInfilM,
    crustThresholdSe: override.crustThresholdSe ?? DEFAULT_INFILTRATION_PARAMS.crustThresholdSe,
    minCrustFactor: override.minCrustFactor ?? DEFAULT_INFILTRATION_PARAMS.minCrustFactor,
    maxRootFactor: override.maxRootFactor ?? DEFAULT_INFILTRATION_PARAMS.maxRootFactor,
    rootMaturityYears: override.rootMaturityYears ?? DEFAULT_INFILTRATION_PARAMS.rootMaturityYears,
  };
  if (!Number.isFinite(p.minCumInfilM) || p.minCumInfilM <= 0) throw new RangeError(`Invalid minCumInfilM: ${p.minCumInfilM}.`);
  if (!Number.isFinite(p.crustThresholdSe) || p.crustThresholdSe < 0 || p.crustThresholdSe > 1) throw new RangeError(`Invalid crustThresholdSe: ${p.crustThresholdSe}.`);
  if (!Number.isFinite(p.minCrustFactor) || p.minCrustFactor <= 0 || p.minCrustFactor > 1) throw new RangeError(`Invalid minCrustFactor: ${p.minCrustFactor}.`);
  if (!Number.isFinite(p.maxRootFactor) || p.maxRootFactor < 1) throw new RangeError(`Invalid maxRootFactor: ${p.maxRootFactor}.`);
  if (!Number.isFinite(p.rootMaturityYears) || p.rootMaturityYears <= 0) throw new RangeError(`Invalid rootMaturityYears: ${p.rootMaturityYears}.`);
  return p;
}

/** Smooth saturating root macropore multiplier f_root(age) in [1, maxRootFactor], scaled by vegetation type. */
export function computeRootMacroporeFactor(
  vegAgeYears: number,
  params: InfiltrationParams = DEFAULT_INFILTRATION_PARAMS,
  rootMacroporeScale = 1.0,
): number {
  if (
    !Number.isFinite(vegAgeYears) ||
    vegAgeYears <= 0 ||
    params.maxRootFactor <= 1 ||
    !Number.isFinite(rootMacroporeScale) ||
    rootMacroporeScale <= 0
  ) {
    return 1;
  }
  return 1 + (params.maxRootFactor - 1) * rootMacroporeScale * (1 - Math.exp(-vegAgeYears / params.rootMaturityYears));
}

/** Dry-crust hydrophobicity factor f_crust(theta_0) in [minCrustFactor, 1.0]. */
export function computeDryCrustFactor(
  theta0: number,
  porosity0: number,
  residualTheta0: number,
  params: InfiltrationParams = DEFAULT_INFILTRATION_PARAMS,
): number {
  if (params.crustThresholdSe <= 0 || params.minCrustFactor >= 1) return 1;
  const thetaR = Math.min(residualTheta0, porosity0);
  const span = porosity0 - thetaR;
  if (span <= 1e-9) return 1;
  const se = Math.max(0, Math.min(1, (theta0 - thetaR) / span));
  if (se >= params.crustThresholdSe) return 1;
  return params.minCrustFactor + (1 - params.minCrustFactor) * (se / params.crustThresholdSe);
}

/** Modified Green-Ampt infiltration capacity [m/s]. */
export function computeGreenAmptCapacity(
  kEff: number,
  suctionHeadM: number,
  pondedDepthM: number,
  porosity0: number,
  theta0: number,
  cumInfilM: number,
  minCumInfilM: number = DEFAULT_INFILTRATION_PARAMS.minCumInfilM,
): number {
  if (kEff <= 0) return 0;
  const deficit = Math.max(0, porosity0 - theta0);
  if (deficit <= 0) return 0;
  const head = Math.max(0, suctionHeadM) + Math.max(0, pondedDepthM);
  return kEff * (1 + (head * deficit) / Math.max(cumInfilM, minCumInfilM));
}

/** Executes one modified Green-Ampt infiltration step (surface h -> layer 0). */
export function stepInfiltration(
  arena: SimStateArena,
  dtSub: number,
  options: StepInfiltrationOptions = {},
): InfiltrationStepResult {
  if (!Number.isFinite(dtSub) || dtSub < 0) {
    throw new RangeError(`dtSub must be finite and >= 0, got ${dtSub}.`);
  }
  const params = resolveInfiltrationParams(options.params);
  const carry = options.carry ?? null;
  if (carry) validateCarryState(carry, arena);
  if (dtSub === 0) {
    if (options.ledger) reconcileArenaMassBalance(options.ledger, arena);
    return EMPTY_INFIL_RESULT;
  }

  const { cellCount, h, qx, qy, layerDz, layerPorosity, layerKs, layerTheta, layerMatId, cumInfil, vegType, vegAge } = arena;
  const cellArea = arena.config.dx * arena.config.dx;
  const useCarry = carry !== null;
  let infiltratedDepthSum = 0;
  let maxInfiltrationRateMs = 0;
  let infiltratingCellCount = 0;
  let crustLimitedCellCount = 0;
  let hortonianExcessCellCount = 0;

  for (let i = 0; i < cellCount; i++) {
    const hCur = h[i] ?? 0;
    const hC = useCarry && hCur === (carry.hPrev[i] ?? 0) ? (carry.hCarry[i] ?? 0) : 0;
    const hExact = hCur + hC;
    if (hExact <= 0) continue;

    const dz0 = layerDz[i] ?? 0;
    const phi0 = layerPorosity[i] ?? 0;
    const ks0 = layerKs[i] ?? 0;
    const tCur = layerTheta[i] ?? 0;
    const tC = useCarry && tCur === (carry.thetaPrev[i] ?? 0) ? (carry.thetaCarry[i] ?? 0) : 0;
    const thetaExact = tCur + tC;
    const availableStorage = (phi0 - thetaExact) * dz0;
    if (dz0 <= 0 || phi0 <= 0 || ks0 <= 0 || availableStorage <= 0) {
      hortonianExcessCellCount++;
      continue;
    }

    const mat = SOIL_MATERIALS[layerMatId[i] ?? 0];
    if (!mat) continue;

    const vegSpec = VEGETATION_SPECS[vegType[i] ?? 0] ?? VEGETATION_SPECS[0]!;
    const fRoot = computeRootMacroporeFactor(vegAge[i] ?? 0, params, vegSpec.rootMacroporeScale);
    const fCrust = computeDryCrustFactor(thetaExact, phi0, mat.residualTheta, params);
    const fCap = computeGreenAmptCapacity(
      ks0 * fRoot * fCrust, mat.suctionHeadM, hExact, phi0, thetaExact, cumInfil[i] ?? 0, params.minCumInfilM,
    );
    const desiredInfil = Math.min(hExact, fCap * dtSub, availableStorage);
    if (desiredInfil <= 0) { hortonianExcessCellCount++; continue; }

    let actualInfil: number;
    let hRemaining: number;
    if (useCarry) {
      const hNewExact = Math.max(0, hExact - desiredInfil);
      const tNewExact = Math.min(phi0, thetaExact + desiredInfil / dz0);
      const hNext = hNewExact <= 0 ? 0 : Math.fround(hNewExact);
      const tNext = Math.fround(tNewExact);
      h[i] = hNext; carry.hPrev[i] = hNext; carry.hCarry[i] = hNewExact - hNext;
      layerTheta[i] = tNext; carry.thetaPrev[i] = tNext; carry.thetaCarry[i] = tNewExact - tNext;
      actualInfil = desiredInfil;
      hRemaining = hNewExact;
    } else {
      const removedH = hCur - Math.fround(Math.max(0, hCur - desiredInfil));
      if (removedH <= 0) { hortonianExcessCellCount++; continue; }
      const tNext = Math.fround(Math.min(phi0, tCur + removedH / dz0));
      const addedSoil = (tNext - tCur) * dz0;
      if (addedSoil <= 0) { hortonianExcessCellCount++; continue; }
      const hFinal = Math.fround(Math.max(0, hCur - addedSoil));
      h[i] = hFinal;
      layerTheta[i] = tNext;
      actualInfil = addedSoil;
      hRemaining = hFinal;
    }

    const hNew = h[i] ?? 0;
    const qxi = qx[i] ?? 0;
    const qyi = qy[i] ?? 0;
    if (hNew <= 0) {
      qx[i] = 0;
      qy[i] = 0;
    } else if ((qxi !== 0 || qyi !== 0) && hCur > 0 && hNew < hCur) {
      const ratio = hNew / hCur;
      qx[i] = qxi * ratio;
      qy[i] = qyi * ratio;
    }

    cumInfil[i] = (cumInfil[i] ?? 0) + actualInfil;
    infiltratedDepthSum += actualInfil;
    infiltratingCellCount++;
    if (fCrust < 1) crustLimitedCellCount++;
    const rate = actualInfil / dtSub;
    if (rate > maxInfiltrationRateMs) maxInfiltrationRateMs = rate;
    if (hRemaining > 0) hortonianExcessCellCount++;
  }

  if (options.ledger) reconcileArenaMassBalance(options.ledger, arena);
  return { infiltratedVolumeM3: infiltratedDepthSum * cellArea, maxInfiltrationRateMs, infiltratingCellCount, crustLimitedCellCount, hortonianExcessCellCount };
}

import { reconcileArenaMassBalance, type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIALS } from '../state/soilProfiles';
import { markCellActive } from '../state/tileMask';
import { validateCarryState, type SubsurfaceCarryState } from './infiltration';

const MIN_BROOKS_COREY_LAMBDA = 0.05;
const MAT_COUNT = SOIL_MATERIALS.length;
const MAT_RES_THETA = Float64Array.from(SOIL_MATERIALS, (m) => m.residualTheta);
const MAT_FC_F32 = Float32Array.from(SOIL_MATERIALS, (m) => Math.fround(m.fieldCapacity));
const MAT_BC_EXP = Float64Array.from(SOIL_MATERIALS, (m) => 2 / Math.max(MIN_BROOKS_COREY_LAMBDA, m.brooksCoreyLambda) + 3);

export interface PercolationParams {
  /** Caps downward drainage at lower layer Ks_{k+1} so aquitards perch water (default true). */
  readonly limitByLowerLayerKs: boolean;
}

export const DEFAULT_PERCOLATION_PARAMS: PercolationParams = Object.freeze({
  limitByLowerLayerKs: true,
});

export interface StepPercolationOptions {
  readonly params?: Partial<PercolationParams>;
  readonly ledger?: MassBalanceLedger | null;
  readonly carry?: SubsurfaceCarryState | null;
  /** Wake 16x16 SWE active tiles when Dunne exfiltration wets the surface (default true). */
  readonly activateTilesOnExfiltration?: boolean;
}

export interface PercolationStepResult {
  readonly percolatedVolumeM3: number;
  readonly upwardCascadeVolumeM3: number;
  readonly exfiltratedVolumeM3: number;
  readonly exfiltratingCellCount: number;
}

/** Computes effective saturation S_e = clamp((theta - theta_r) / (phi - theta_r), 0, 1). */
export function computeEffectiveSaturation(theta: number, porosity: number, residualTheta: number): number {
  const thetaR = Math.min(residualTheta, porosity);
  const span = porosity - thetaR;
  if (span <= 1e-9) return theta >= porosity ? 1 : 0;
  return Math.max(0, Math.min(1, (theta - thetaR) / span));
}

/** Brooks-Corey unsaturated conductivity K(theta) = Ks * S_e^(2b + 3), b = 1 / lambda. */
export function computeBrooksCoreyConductivity(
  theta: number,
  porosity: number,
  residualTheta: number,
  ks: number,
  brooksCoreyLambda: number,
): number {
  if (ks <= 0 || porosity <= 0) return 0;
  const se = computeEffectiveSaturation(theta, porosity, residualTheta);
  if (se <= 0) return 0;
  if (se >= 1) return ks;
  const lambda = Math.max(MIN_BROOKS_COREY_LAMBDA, brooksCoreyLambda);
  return ks * Math.pow(se, 2 / lambda + 3);
}

/**
 * Executes one multi-layer vertical percolation step across all 5..10 soil layers:
 * 1. Bottom-up Brooks-Corey gravity drainage (layer k -> k+1 above field capacity).
 * 2. Upward saturation cascade (overfilled layer k -> k-1) and Dunne saturation-excess
 *    exfiltration from layer 0 directly onto surface water depth h.
 */
export function stepPercolation(
  arena: SimStateArena,
  dtSub: number,
  options: StepPercolationOptions = {},
): PercolationStepResult {
  if (!Number.isFinite(dtSub) || dtSub < 0) {
    throw new RangeError(`dtSub must be finite and >= 0, got ${dtSub}.`);
  }
  const carry = options.carry ?? null;
  if (carry) validateCarryState(carry, arena);

  const limitByLowerLayerKs =
    options.params?.limitByLowerLayerKs ?? DEFAULT_PERCOLATION_PARAMS.limitByLowerLayerKs;
  const activateTiles = options.activateTilesOnExfiltration ?? true;

  const { nx, dx, nLayers } = arena.config;
  const { cellCount, h, layerDz, layerPorosity, layerKs, layerTheta, layerMatId } = arena;
  const cellArea = dx * dx;
  const useCarry = carry !== null;
  const hCarry = carry?.hCarry;
  const hPrev = carry?.hPrev;
  const thetaCarry = carry?.thetaCarry;
  const thetaPrev = carry?.thetaPrev;

  // Scratch buffers allocated once per step (zero heap allocation inside cell loop)
  const wExact = new Float64Array(nLayers);
  const capBuf = new Float64Array(nLayers);
  const dzBuf = new Float64Array(nLayers);

  let percolatedDepthSum = 0;
  let upwardDepthSum = 0;
  let exfilDepthSum = 0;
  let exfiltratingCellCount = 0;

  for (let i = 0; i < cellCount; i++) {
    let hasOverfill = false;
    let anyAboveFc = false;
    for (let k = 0; k < nLayers; k++) {
      const idx = k * cellCount + i;
      const dz = layerDz[idx]!;
      const phi = layerPorosity[idx]!;
      const tCur = layerTheta[idx]!;
      const tC = useCarry && tCur === thetaPrev![idx]! ? thetaCarry![idx]! : 0;
      const tExact = tCur + tC;
      const w = tExact > 0 ? tExact * dz : 0;
      const cap = phi > 0 && dz > 0 ? phi * dz : 0;
      dzBuf[k] = dz;
      capBuf[k] = cap;
      wExact[k] = w;
      if (w > cap) hasOverfill = true;
      else if (k < nLayers - 1 && tExact > MAT_FC_F32[layerMatId[idx]!]!) anyAboveFc = true;
    }

    if (!hasOverfill && (!anyAboveFc || dtSub <= 0)) continue;
    let cellChanged = hasOverfill;

    // Pass 1: Bottom-up Brooks-Corey downward gravity drainage (k -> k+1)
    if (dtSub > 0 && (anyAboveFc || hasOverfill)) {
      for (let k = nLayers - 2; k >= 0; k--) {
        const dzK = dzBuf[k]!;
        const dzNext = dzBuf[k + 1]!;
        if (dzK <= 0 || dzNext <= 0) continue;

        const spaceBelow = capBuf[k + 1]! - wExact[k + 1]!;
        if (spaceBelow <= 0) continue;

        const idxK = k * cellCount + i;
        const phiK = layerPorosity[idxK]!;
        const ksK = layerKs[idxK]!;
        if (phiK <= 0 || ksK <= 0) continue;

        const matId = layerMatId[idxK]!;
        if (matId >= MAT_COUNT) continue;

        const thetaK = wExact[k]! / dzK;
        const resRaw = MAT_RES_THETA[matId]!;
        const thetaR = resRaw < phiK ? resRaw : phiK;
        const fcRaw = MAT_FC_F32[matId]!;
        const fcClamped = fcRaw < phiK ? fcRaw : phiK;
        const thetaFc = fcClamped > thetaR ? fcClamped : thetaR;
        const drainable = (thetaK - thetaFc) * dzK;
        if (drainable <= 0) continue;

        const span = phiK - thetaR;
        let kUnsat = 0;
        if (span <= 1e-9) {
          kUnsat = thetaK >= phiK ? ksK : 0;
        } else {
          const se = (thetaK - thetaR) / span;
          if (se >= 1) kUnsat = ksK;
          else if (se > 0) kUnsat = ksK * Math.pow(se, MAT_BC_EXP[matId]!);
        }
        const idxNext = (k + 1) * cellCount + i;
        const nextKs = layerKs[idxNext]!;
        const kEff = limitByLowerLayerKs && nextKs < kUnsat ? nextKs : kUnsat;
        if (kEff <= 0) continue;

        const rawDrain = kEff * dtSub;
        let drainage = rawDrain < drainable ? rawDrain : drainable;
        if (spaceBelow < drainage) drainage = spaceBelow;
        if (drainage > 0) {
          wExact[k] = wExact[k]! - drainage;
          wExact[k + 1] = wExact[k + 1]! + drainage;
          percolatedDepthSum += drainage;
          cellChanged = true;
        }
      }
    }

    if (!cellChanged) continue;

    // Pass 2: Upward saturation cascade & Dunne saturation-excess exfiltration
    let cellExfil = 0;
    for (let k = nLayers - 1; k >= 0; k--) {
      const excess = wExact[k]! - capBuf[k]!;
      if (excess <= 0) continue;
      wExact[k] = capBuf[k]!;
      if (k > 0) {
        wExact[k - 1] = wExact[k - 1]! + excess;
        upwardDepthSum += excess;
      } else {
        cellExfil = excess;
      }
    }

    // Pass 3: Conservative Float32 write-back
    if (useCarry) {
      for (let k = 0; k < nLayers; k++) {
        const dz = dzBuf[k]!;
        if (dz <= 0) continue;
        const idx = k * cellCount + i;
        const phi = layerPorosity[idx] ?? 0;
        const tExact = Math.max(0, Math.min(phi, wExact[k]! / dz));
        const tNext = Math.fround(tExact);
        layerTheta[idx] = tNext;
        thetaPrev![idx] = tNext;
        thetaCarry![idx] = tExact - tNext;
      }
      if (cellExfil > 0) {
        const hCur = h[i] ?? 0;
        const hC = hCur === (hPrev![i] ?? 0) ? (hCarry![i] ?? 0) : 0;
        const hExact = hCur + hC + cellExfil;
        const hNext = Math.fround(hExact);
        h[i] = hNext;
        hPrev![i] = hNext;
        hCarry![i] = hExact - hNext;
      }
    } else {
      let residual = 0;
      for (let k = nLayers - 1; k >= 0; k--) {
        const dz = dzBuf[k]!;
        if (dz <= 0) continue;
        const idx = k * cellCount + i;
        const phi = layerPorosity[idx] ?? 0;
        const cap = capBuf[k]!;
        let wAdj = wExact[k]! + residual;
        if (wAdj < 0) {
          residual = wAdj;
          wAdj = 0;
        } else if (wAdj > cap) {
          residual = wAdj - cap;
          wAdj = cap;
        } else {
          residual = 0;
        }
        const tNext = Math.max(0, Math.min(phi, Math.fround(wAdj / dz)));
        layerTheta[idx] = tNext;
        residual += wAdj - tNext * dz;
      }
      if (cellExfil > 0) {
        const hCur = h[i] ?? 0;
        h[i] = Math.fround(Math.max(0, hCur + cellExfil + residual));
      }
    }

    if (cellExfil > 0) {
      exfilDepthSum += cellExfil;
      exfiltratingCellCount++;
      if (activateTiles) {
        markCellActive(arena, i % nx, (i / nx) | 0, 'cardinal');
      }
    }
  }

  if (options.ledger) {
    reconcileArenaMassBalance(options.ledger, arena);
  }

  return {
    percolatedVolumeM3: percolatedDepthSum * cellArea,
    upwardCascadeVolumeM3: upwardDepthSum * cellArea,
    exfiltratedVolumeM3: exfilDepthSum * cellArea,
    exfiltratingCellCount,
  };
}

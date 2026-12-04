import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIAL_IDS } from '../state/soilProfiles';
import { NO_DEPTH_SENTINEL } from './columnTypes';
import { GROUNDWATER_SAT_THRESHOLD, ROOT_ZONE_DEPTH_M, interpolatePhreaticDepth } from './derivedFieldRules';

export { GROUNDWATER_SAT_THRESHOLD, ROOT_ZONE_DEPTH_M } from './derivedFieldRules';
// Layer-outer field writers (bit-identical to the per-cell kernels below).
export { computeBedrockDepth, computeGroundwaterDepth, computeRootZoneSaturation } from './derivedFieldWriters';

/** Mutable zero-allocation scratch slot populated by evalCellGroundwaterKernel(). */
export interface MutableGroundwaterCell {
  depthM: number;
  perched: number;
}

/** Single-cell groundwater classification result used by public readers & tests. */
export interface CellGroundwaterResult {
  readonly depthM: number;
  readonly perched: boolean;
}

/**
 * Shared single-cell kernel for thickness-weighted root-zone saturation θ/φ in [0, 1] over [0, maxDepthM].
 * Mirrored arithmetic-for-arithmetic by computeRootZoneSaturation (derivedFieldWriters.ts) so cell & field never diverge.
 */
export function computeCellRootZoneSaturation(
  arena: SimStateArena,
  cellIdx: number,
  maxDepthM: number = ROOT_ZONE_DEPTH_M,
): number {
  const { nLayers } = arena.config;
  const { cellCount, layerDz, layerPorosity, layerTheta } = arena;
  let depth = 0;
  let weightedSat = 0;
  let totalWeight = 0;
  for (let l = 0; l < nLayers; l++) {
    const idx = l * cellCount + cellIdx;
    const dz = layerDz[idx]!;
    if (dz <= 0) continue;
    const rem = maxDepthM - depth;
    if (rem <= 0) break;
    const slice = dz < rem ? dz : rem;
    const phi = layerPorosity[idx]!;
    let sat = phi > 0 ? layerTheta[idx]! / phi : 0;
    if (sat < 0) sat = 0;
    else if (sat > 1) sat = 1;
    weightedSat += sat * slice;
    totalWeight += slice;
    depth += dz;
  }
  return totalWeight > 0 ? weightedSat / totalWeight : 0;
}

/**
 * Shared zero-allocation single-pass cell kernel for groundwater depth [m] and perched status.
 * Writes directly into `out`; computeGroundwaterDepth (derivedFieldWriters.ts) mirrors the same rule layer-outer:
 * - Bottom-up contiguous saturated block -> phreatic water table (smooth sub-layer interpolation above)
 * - Saturated layer above an unsaturated layer -> perched water table (perched = 1)
 * - No saturated layer -> NO_DEPTH_SENTINEL (-1), perched = 0
 */
export function evalCellGroundwaterKernel(
  arena: SimStateArena,
  cellIdx: number,
  out: MutableGroundwaterCell,
): void {
  const { nLayers } = arena.config;
  const { cellCount, layerDz, layerPorosity, layerTheta, layerMatId } = arena;

  let cumDepth = 0;
  let firstSat = -1;
  let firstSatDepth = 0;
  let perched = 0;
  let phreaticTop = -1;
  let phreaticTopDepth = 0;
  let inBottomSat = false;

  for (let l = 0; l < nLayers; l++) {
    const idx = l * cellCount + cellIdx;
    const dz = layerDz[idx]!;
    const phi = layerPorosity[idx]!;
    if (dz > 0 && phi > 0) {
      if (layerTheta[idx]! >= phi * GROUNDWATER_SAT_THRESHOLD) {
        if (firstSat < 0) { firstSat = l; firstSatDepth = cumDepth; }
        if (!inBottomSat) { inBottomSat = true; phreaticTop = l; phreaticTopDepth = cumDepth; }
      } else {
        if (firstSat >= 0) perched = 1;
        inBottomSat = false;
        phreaticTop = -1;
      }
    }
    if (dz > 0) cumDepth += dz;
  }

  out.perched = perched;
  if (firstSat < 0) {
    out.depthM = NO_DEPTH_SENTINEL;
    return;
  }
  if (perched !== 0) {
    out.depthM = firstSatDepth;
    return;
  }

  const aboveIdx = phreaticTop > 0 ? (phreaticTop - 1) * cellCount + cellIdx : -1;
  out.depthM = interpolatePhreaticDepth(layerDz, layerPorosity, layerTheta, layerMatId, aboveIdx, phreaticTopDepth);
}

const SHARED_GW_SCRATCH: MutableGroundwaterCell = { depthM: NO_DEPTH_SENTINEL, perched: 0 };

/** Evaluates groundwater depth & perched flag for one cell using the shared kernel. */
export function evaluateCellGroundwater(arena: SimStateArena, cellIdx: number): CellGroundwaterResult {
  evalCellGroundwaterKernel(arena, cellIdx, SHARED_GW_SCRATCH);
  return { depthM: SHARED_GW_SCRATCH.depthM, perched: SHARED_GW_SCRATCH.perched !== 0 };
}

/** Computes cumulative thickness [m] down to the top of the first BEDROCK layer, or -1 if absent. */
export function computeCellBedrockDepth(arena: SimStateArena, cellIdx: number): number {
  const { nLayers } = arena.config;
  const { cellCount, layerDz, layerMatId } = arena;
  let depth = 0;
  for (let l = 0; l < nLayers; l++) {
    const idx = l * cellCount + cellIdx;
    if (layerMatId[idx] === SOIL_MATERIAL_IDS.BEDROCK) return depth;
    const dz = layerDz[idx]!;
    if (dz > 0) depth += dz;
  }
  return NO_DEPTH_SENTINEL;
}

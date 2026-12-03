import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIAL_IDS, SOIL_MATERIALS } from '../state/soilProfiles';
import { NO_DEPTH_SENTINEL } from './columnTypes';

/** Saturation ratio θ/φ threshold at or above which a soil layer is treated as saturated. */
export const GROUNDWATER_SAT_THRESHOLD = 0.95;

/** Default root-zone integration depth [m] for the Soil Moisture map layer (Review #7 §4.1). */
export const ROOT_ZONE_DEPTH_M = 1.0;

/** Pre-baked flat lookup table of material field capacities to avoid object reads in hot 256² loops. */
const MAT_FIELD_CAPACITY = new Float32Array(16);
for (const mat of SOIL_MATERIALS) {
  if (mat.id >= 0 && mat.id < MAT_FIELD_CAPACITY.length) {
    MAT_FIELD_CAPACITY[mat.id] = mat.fieldCapacity;
  }
}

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
 * Called by both computeCellRootZoneSaturation and computeRootZoneSaturation so cell & field never diverge.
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
 * Writes directly into `out` so both evaluateCellGroundwater and computeGroundwaterDepth share one rule:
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

  let depth = phreaticTopDepth;
  if (phreaticTop > 0) {
    const aboveIdx = (phreaticTop - 1) * cellCount + cellIdx;
    const dzAbove = layerDz[aboveIdx]!;
    const phiAbove = layerPorosity[aboveIdx]!;
    if (dzAbove > 0 && phiAbove > 0) {
      const matId = layerMatId[aboveIdx]!;
      const fcRaw = matId < 16 ? MAT_FIELD_CAPACITY[matId]! : phiAbove;
      const fc = fcRaw < phiAbove ? fcRaw : phiAbove;
      const thetaAbove = layerTheta[aboveIdx]!;
      const span = phiAbove - fc;
      if (span > 1e-4 && thetaAbove > fc + 1e-4) {
        let frac = (thetaAbove - fc) / span;
        if (frac > 1) frac = 1;
        depth -= frac * dzAbove;
        if (depth < 0) depth = 0;
      }
    }
  }
  out.depthM = depth;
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

/** Zero-allocation field writer for root-zone saturation (0..1 m); 256² × 6 runs < 3 ms in Node. */
export function computeRootZoneSaturation(
  arena: SimStateArena,
  out: Float32Array,
  maxDepthM: number = ROOT_ZONE_DEPTH_M,
): Float32Array {
  const { cellCount } = arena;
  if (out.length < cellCount) {
    throw new RangeError(`Root-zone output length (${out.length}) < cellCount (${cellCount}).`);
  }
  for (let i = 0; i < cellCount; i++) {
    out[i] = computeCellRootZoneSaturation(arena, i, maxDepthM);
  }
  return out;
}

/** Zero-allocation field writer for groundwater depth [m] using the shared single-pass cell kernel. */
export function computeGroundwaterDepth(
  arena: SimStateArena,
  outDepthM: Float32Array,
  outPerched?: Uint8Array | null,
): Float32Array {
  const { cellCount } = arena;
  if (outDepthM.length < cellCount) {
    throw new RangeError(`Groundwater output length (${outDepthM.length}) < cellCount (${cellCount}).`);
  }
  if (outPerched && outPerched.length < cellCount) {
    throw new RangeError(`Perched output length (${outPerched.length}) < cellCount (${cellCount}).`);
  }
  const slot = SHARED_GW_SCRATCH;
  for (let i = 0; i < cellCount; i++) {
    evalCellGroundwaterKernel(arena, i, slot);
    outDepthM[i] = slot.depthM;
    if (outPerched) outPerched[i] = slot.perched;
  }
  return outDepthM;
}

/**
 * Zero-allocation layer-outer field writer for depth to BEDROCK [m] (static per terrainRevision).
 * Uses sequential layer scans for L1 cache locality; writes NO_DEPTH_SENTINEL (-1) if absent.
 */
export function computeBedrockDepth(arena: SimStateArena, outBedrockDepthM: Float32Array): Float32Array {
  const { nLayers } = arena.config;
  const { cellCount, layerDz, layerMatId } = arena;
  if (outBedrockDepthM.length < cellCount) {
    throw new RangeError(`Bedrock output length (${outBedrockDepthM.length}) < cellCount (${cellCount}).`);
  }
  const bedrockId = SOIL_MATERIAL_IDS.BEDROCK;
  outBedrockDepthM.fill(-1, 0, cellCount);
  for (let l = 0; l < nLayers; l++) {
    const base = l * cellCount;
    for (let i = 0; i < cellCount; i++) {
      const cur = outBedrockDepthM[i]!;
      if (cur >= 0) continue;
      if (layerMatId[base + i] === bedrockId) {
        outBedrockDepthM[i] = -(cur + 1);
      } else {
        const dz = layerDz[base + i]!;
        if (dz > 0) outBedrockDepthM[i] = cur - dz;
      }
    }
  }
  for (let i = 0; i < cellCount; i++) {
    if (outBedrockDepthM[i]! < 0) outBedrockDepthM[i] = NO_DEPTH_SENTINEL;
  }
  return outBedrockDepthM;
}

import { SOIL_MATERIALS } from '../state/soilProfiles';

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

/**
 * Shared phreatic-surface rule used by the cell kernel and the layer-outer field writer:
 * starting from the top of the bottom saturated block, rise smoothly into the layer above
 * by how far its moisture sits between field capacity and saturation. `aboveIdx` is the layer-array
 * index of the layer just above the saturated block, or -1 when the block starts at the surface.
 */
export function interpolatePhreaticDepth(
  dzArr: Float32Array,
  phiArr: Float32Array,
  thetaArr: Float32Array,
  matArr: Uint8Array,
  aboveIdx: number,
  phreaticTopDepth: number,
): number {
  let depth = phreaticTopDepth;
  if (aboveIdx < 0) return depth;
  const dzAbove = dzArr[aboveIdx]!;
  const phiAbove = phiArr[aboveIdx]!;
  if (dzAbove > 0 && phiAbove > 0) {
    const matId = matArr[aboveIdx]!;
    const fcRaw = matId < 16 ? MAT_FIELD_CAPACITY[matId]! : phiAbove;
    const fc = fcRaw < phiAbove ? fcRaw : phiAbove;
    const thetaAbove = thetaArr[aboveIdx]!;
    const span = phiAbove - fc;
    if (span > 1e-4 && thetaAbove > fc + 1e-4) {
      let frac = (thetaAbove - fc) / span;
      if (frac > 1) frac = 1;
      depth -= frac * dzAbove;
      if (depth < 0) depth = 0;
    }
  }
  return depth;
}

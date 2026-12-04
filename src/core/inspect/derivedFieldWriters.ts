import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIAL_IDS } from '../state/soilProfiles';
import { NO_DEPTH_SENTINEL } from './columnTypes';
import { GROUNDWATER_SAT_THRESHOLD, ROOT_ZONE_DEPTH_M, interpolatePhreaticDepth } from './derivedFieldRules';

/**
 * Layer-outer field writers for the inspection map layers (Risk 13, Session 25.5).
 * Cells are processed in chunks of CHUNK; inside a chunk the loop runs layer by layer so every
 * read is a sequential scan of one layer plane. Each chunk is handled by a small function that is
 * called many times per field, so V8 optimizes it as an ordinary hot function within a few calls
 * instead of churning through on-stack-replacement deopts of one big nested loop. Per-cell running state lives in Float64 scratch,
 * so the arithmetic (and its order) is exactly that of the per-cell kernels in derivedFields.ts:
 * the outputs are bit-identical to evaluating those kernels cell by cell.
 */
const CHUNK = 4096;
const SCRATCH_A = new Float64Array(CHUNK);
const SCRATCH_B = new Float64Array(CHUNK);
const SCRATCH_C = new Float64Array(CHUNK);
const SCRATCH_MASK = new Uint32Array(CHUNK);

/** Zero-allocation field writer for root-zone saturation (0..1 m); 256² × 6 runs < 3 ms in Node. */
export function computeRootZoneSaturation(
  arena: SimStateArena,
  out: Float32Array,
  maxDepthM: number = ROOT_ZONE_DEPTH_M,
): Float32Array {
  const cellCount = arena.cellCount;
  if (out.length < cellCount) {
    throw new RangeError(`Root-zone output length (${out.length}) < cellCount (${cellCount}).`);
  }
  for (let c0 = 0; c0 < cellCount; c0 += CHUNK) {
    const n = cellCount - c0 < CHUNK ? cellCount - c0 : CHUNK;
    rootZoneChunk(arena.layerDz, arena.layerPorosity, arena.layerTheta, arena.config.nLayers, cellCount, c0, n,
      maxDepthM, out);
  }
  return out;
}

/** Layer-outer root-zone integration for cells [c0, c0 + n) (one small hot function, see below). */
function rootZoneChunk(
  layerDz: Float32Array,
  layerPorosity: Float32Array,
  layerTheta: Float32Array,
  nLayers: number,
  cellCount: number,
  c0: number,
  n: number,
  maxDepthM: number,
  out: Float32Array,
): void {
  const depth = SCRATCH_A;
  const weightedSat = SCRATCH_B;
  const totalWeight = SCRATCH_C;
  depth.fill(0, 0, n);
  weightedSat.fill(0, 0, n);
  totalWeight.fill(0, 0, n);
  for (let l = 0; l < nLayers; l++) {
    const base = l * cellCount + c0;
    let open = false; // does any cell in this chunk still have root zone left below this layer?
    for (let k = 0; k < n; k++) {
      const idx = base + k;
      const dz = layerDz[idx]!;
      if (dz <= 0) { open = true; continue; }
      const d = depth[k]!;
      const rem = maxDepthM - d;
      // The per-cell kernel breaks here; later layers can no longer contribute, so skipping is equivalent.
      if (rem <= 0) continue;
      const slice = dz < rem ? dz : rem;
      const phi = layerPorosity[idx]!;
      let sat = phi > 0 ? layerTheta[idx]! / phi : 0;
      if (sat < 0) sat = 0;
      else if (sat > 1) sat = 1;
      weightedSat[k] = weightedSat[k]! + sat * slice;
      totalWeight[k] = totalWeight[k]! + slice;
      const next = d + dz;
      depth[k] = next;
      if (next < maxDepthM) open = true;
    }
    if (!open) break; // every cell already hit `rem <= 0`: the per-cell kernel would break too
  }
  for (let k = 0; k < n; k++) {
    const tw = totalWeight[k]!;
    out[c0 + k] = tw > 0 ? weightedSat[k]! / tw : 0;
  }
}

/**
 * Zero-allocation layer-outer field writer for groundwater depth [m] and perched flag.
 * The layer sweep only records, per cell, a bitmask of saturated (bits 0-15) and unsaturated
 * (bits 16-31) layers (nLayers <= 10). That is all the kernel's rule needs: without an unsaturated
 * layer below the first saturated one the column is not perched, so the bottom saturated block
 * starts exactly at that first saturated layer.
 */
export function computeGroundwaterDepth(
  arena: SimStateArena,
  outDepthM: Float32Array,
  outPerched?: Uint8Array | null,
): Float32Array {
  const nLayers = arena.config.nLayers;
  const cellCount = arena.cellCount;
  if (outDepthM.length < cellCount) {
    throw new RangeError(`Groundwater output length (${outDepthM.length}) < cellCount (${cellCount}).`);
  }
  if (outPerched && outPerched.length < cellCount) {
    throw new RangeError(`Perched output length (${outPerched.length}) < cellCount (${cellCount}).`);
  }
  const mask = SCRATCH_MASK;
  for (let c0 = 0; c0 < cellCount; c0 += CHUNK) {
    const n = cellCount - c0 < CHUNK ? cellCount - c0 : CHUNK;
    sweepSaturationMask(arena.layerDz, arena.layerPorosity, arena.layerTheta, nLayers, cellCount, c0, n, mask);
    resolveGroundwaterChunk(arena, c0, n, mask, outDepthM, outPerched ?? null);
  }
  return outDepthM;
}

/** Layer-outer sweep: ORs each cell's saturated / unsaturated layer bits into `mask[0..n)`. */
function sweepSaturationMask(
  layerDz: Float32Array,
  layerPorosity: Float32Array,
  layerTheta: Float32Array,
  nLayers: number,
  cellCount: number,
  c0: number,
  n: number,
  mask: Uint32Array,
): void {
  // Imported bindings are hoisted into locals: test runners may wrap them in getters.
  const satThreshold = GROUNDWATER_SAT_THRESHOLD;
  mask.fill(0, 0, n);
  // Two layers per sweep halves the mask read-modify-writes; an odd last layer pairs with itself
  // (OR-ing the same bits twice is idempotent).
  for (let l = 0; l < nLayers; l += 2) {
    const l2 = l + 1 < nLayers ? l + 1 : l;
    const baseA = l * cellCount + c0;
    const baseB = l2 * cellCount + c0;
    const shiftA = l + 16;
    const shiftB = l2 + 16;
    for (let k = 0; k < n; k++) {
      // Branch-free on purpose: saturated vs not flips often between neighbours (~50 % of layers).
      const ia = baseA + k;
      const phiA = layerPorosity[ia]!;
      const validA = layerDz[ia]! > 0 && phiA > 0 ? 1 : 0;
      const satA = layerTheta[ia]! >= phiA * satThreshold ? validA : 0;
      const ib = baseB + k;
      const phiB = layerPorosity[ib]!;
      const validB = layerDz[ib]! > 0 && phiB > 0 ? 1 : 0;
      const satB = layerTheta[ib]! >= phiB * satThreshold ? validB : 0;
      mask[k] = mask[k]! | (satA << l) | ((validA - satA) << shiftA) | (satB << l2) | ((validB - satB) << shiftB);
    }
  }
}

/** Turns the chunk's layer bitmasks into groundwater depth and the perched flag (kernel rule). */
function resolveGroundwaterChunk(
  arena: SimStateArena,
  c0: number,
  n: number,
  mask: Uint32Array,
  outDepthM: Float32Array,
  outPerched: Uint8Array | null,
): void {
  const cellCount = arena.cellCount;
  const layerDz = arena.layerDz;
  const layerPorosity = arena.layerPorosity;
  const layerTheta = arena.layerTheta;
  const layerMatId = arena.layerMatId;
  const noDepth = NO_DEPTH_SENTINEL;
  const interpolate = interpolatePhreaticDepth;
  for (let k = 0; k < n; k++) {
    const cell = c0 + k;
    const m = mask[k]!;
    const sat = m & 0xffff;
    const firstSat = sat === 0 ? 0 : 31 - Math.clz32(sat & -sat);
    // Depth to the top of the first saturated layer, summed top-down exactly like the kernel.
    let depthAbove = 0;
    for (let l = 0, idx = cell; l < firstSat; l++, idx += cellCount) {
      const dz = layerDz[idx]!;
      if (dz > 0) depthAbove += dz;
    }
    const perched = sat !== 0 && m >>> (firstSat + 16) !== 0 ? 1 : 0;
    if (outPerched !== null) outPerched[cell] = perched;
    if (sat === 0) outDepthM[cell] = noDepth;
    else if (perched !== 0) outDepthM[cell] = depthAbove;
    else {
      const aboveIdx = firstSat > 0 ? (firstSat - 1) * cellCount + cell : -1;
      outDepthM[cell] = interpolate(layerDz, layerPorosity, layerTheta, layerMatId, aboveIdx, depthAbove);
    }
  }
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
  const noDepth = NO_DEPTH_SENTINEL;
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
    if (outBedrockDepthM[i]! < 0) outBedrockDepthM[i] = noDepth;
  }
  return outBedrockDepthM;
}

import {
  sampleBarrierBankElevationM,
  type BarrierSegmentSpec,
} from './barrierPlacement';

/** Depth threshold (> 5 cm on first frame after load/reset) defining the permanent channel mask. */
export const CHANNEL_MASK_DEPTH_M = 0.05;

/** Bit flags encoded per cell in the R8 barrier face mask texture. */
export const BARRIER_MASK_WEST = 1;
export const BARRIER_MASK_EAST = 2;
export const BARRIER_MASK_NORTH = 4;
export const BARRIER_MASK_SOUTH = 8;

/** Zero-allocation 2x and 4x max-pooled depth+eta mips ([maxDepth, etaOfMaxDepth] per texel). */
export function computeDepthMaxMips(
  flowRgba: Float32Array,
  elevation: Float32Array,
  nx: number,
  ny: number,
  outMip1: Float32Array,
  outMip2: Float32Array,
): void {
  const m1W = Math.ceil(nx / 2);
  const m1H = Math.ceil(ny / 2);
  for (let my = 0; my < m1H; my++) {
    const y0 = my * 2;
    const y1 = Math.min(ny - 1, y0 + 1);
    for (let mx = 0; mx < m1W; mx++) {
      const x0 = mx * 2;
      const x1 = Math.min(nx - 1, x0 + 1);
      let bestH = 0;
      let bestEta = 0;
      for (let y = y0; y <= y1; y++) {
        const row = y * nx;
        for (let x = x0; x <= x1; x++) {
          const idx = row + x;
          const h = flowRgba[idx * 4] ?? 0;
          if (h > bestH) {
            bestH = h;
            bestEta = (elevation[idx] ?? 0) + h;
          }
        }
      }
      const off = (my * m1W + mx) * 2;
      outMip1[off] = bestH;
      outMip1[off + 1] = bestEta;
    }
  }

  const m2W = Math.ceil(nx / 4);
  const m2H = Math.ceil(ny / 4);
  for (let my = 0; my < m2H; my++) {
    const y0 = my * 2;
    const y1 = Math.min(m1H - 1, y0 + 1);
    for (let mx = 0; mx < m2W; mx++) {
      const x0 = mx * 2;
      const x1 = Math.min(m1W - 1, x0 + 1);
      let bestH = 0;
      let bestEta = 0;
      for (let y = y0; y <= y1; y++) {
        const row = y * m1W;
        for (let x = x0; x <= x1; x++) {
          const srcOff = (row + x) * 2;
          const h = outMip1[srcOff] ?? 0;
          if (h > bestH) {
            bestH = h;
            bestEta = outMip1[srcOff + 1] ?? 0;
          }
        }
      }
      const off = (my * m2W + mx) * 2;
      outMip2[off] = bestH;
      outMip2[off + 1] = bestEta;
    }
  }
}

/** Builds the renderer-side R8 channel mask from initial water depth (> 5 cm). */
export function buildChannelMaskFromDepth(
  waterDepth: Float32Array,
  outMask: Uint8Array,
  thresholdM: number = CHANNEL_MASK_DEPTH_M,
): number {
  const n = Math.min(waterDepth.length, outMask.length);
  let count = 0;
  for (let i = 0; i < n; i++) {
    const h = waterDepth[i]!;
    if (Number.isFinite(h) && h > thresholdM) {
      outMask[i] = 255;
      count++;
    } else {
      outMask[i] = 0;
    }
  }
  return count;
}

/** Rasterizes sub-grid barrier specs into a per-cell 4-bit R8 face mask (W/E/N/S). */
export function rasterizeBarrierFaceMask(
  barriers: readonly BarrierSegmentSpec[],
  elevation: Float32Array,
  nx: number,
  ny: number,
  outMask: Uint8Array,
): number {
  outMask.fill(0);
  if (barriers.length === 0 || nx <= 0 || ny <= 0) return 0;
  const hasElev = elevation.length >= nx * ny;
  let activeFaces = 0;

  for (const b of barriers) {
    if (!Number.isFinite(b.crestM) || b.kind === 'mobile_barrier_retracted') continue;
    if (hasElev) {
      const bankZ = sampleBarrierBankElevationM(elevation, nx, ny, b.axis, b.x, b.y);
      if (b.crestM <= bankZ + 0.01) continue;
    }
    if (b.axis === 'x') {
      if (b.y < 0 || b.y >= ny || b.x < 0 || b.x > nx) continue;
      const row = b.y * nx;
      if (b.x - 1 >= 0 && b.x - 1 < nx) outMask[row + b.x - 1] = (outMask[row + b.x - 1] ?? 0) | BARRIER_MASK_EAST;
      if (b.x >= 0 && b.x < nx) outMask[row + b.x] = (outMask[row + b.x] ?? 0) | BARRIER_MASK_WEST;
      activeFaces++;
    } else {
      if (b.x < 0 || b.x >= nx || b.y < 0 || b.y > ny) continue;
      if (b.y - 1 >= 0 && b.y - 1 < ny) {
        const idxN = (b.y - 1) * nx + b.x;
        outMask[idxN] = (outMask[idxN] ?? 0) | BARRIER_MASK_SOUTH;
      }
      if (b.y >= 0 && b.y < ny) {
        const idxS = b.y * nx + b.x;
        outMask[idxS] = (outMask[idxS] ?? 0) | BARRIER_MASK_NORTH;
      }
      activeFaces++;
    }
  }
  return activeFaces;
}

/** Shallow-bedrock depth threshold [m] matching the subsurface hatch & legend (Review #7 §4.1, P2-3). */
export const SHALLOW_BEDROCK_THRESHOLD_M = 1.0;

/** Returns true if at least one cell has bedrock depth in [0, thresholdM). */
export function hasShallowBedrockCell(
  bedrockDepthM: Float32Array,
  thresholdM: number = SHALLOW_BEDROCK_THRESHOLD_M,
): boolean {
  for (let i = 0; i < bedrockDepthM.length; i++) {
    const d = bedrockDepthM[i]!;
    if (d >= 0 && d < thresholdM) return true;
  }
  return false;
}

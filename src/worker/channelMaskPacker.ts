import { type SimStateArena } from '../core/state/arena';

/** Initial surface depth threshold (> 5 cm) classifying permanent river channel cells. */
export const WORKER_CHANNEL_DEPTH_THRESHOLD_M = 0.05;

/** Wet-fringe depth threshold (> 1 mm) for shallow bank cells connected to the t = 0 river channel. */
export const WORKER_CHANNEL_FRINGE_DEPTH_M = 0.001;

const D8_DX = [-1, 0, 1, -1, 1, -1, 0, 1] as const;
const D8_DY = [-1, -1, -1, 0, 0, 1, 1, 1] as const;
const D8_INV = [Math.SQRT1_2, 1, Math.SQRT1_2, 1, 1, Math.SQRT1_2, 1, Math.SQRT1_2] as const;

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** Marks procedural thalweg cells for dry-start presets (excluding urban basins). */
export function markPresetThalwegCells(
  scenarioId: string | undefined, nx: number, ny: number, outMask: Uint8Array,
): number {
  if (!scenarioId || nx < 2 || ny < 2) return 0;
  let added = 0;
  const invX = 1 / (nx - 1);
  const invY = 1 / (ny - 1);
  if (scenarioId === 'floodplain-town') {
    for (let y = 0; y < ny; y++) {
      const v = y * invY;
      for (let x = 0; x < nx; x++) {
        const meander = 0.26 + 0.015 * Math.sin(x * invX * Math.PI * 2);
        if (Math.abs(v - meander) < 0.068) {
          const i = y * nx + x;
          if (outMask[i] === 0) { outMask[i] = 255; added++; }
        }
      }
    }
  } else if (scenarioId === 'forest-vs-urban') {
    const halfY = ny >> 1;
    for (let y = 0; y < ny; y++) {
      const localV = y < halfY ? y / Math.max(1, halfY - 1) : (y - halfY) / Math.max(1, ny - halfY - 1);
      if (Math.abs(localV - 0.5) < 0.065) {
        const row = y * nx;
        for (let x = 0; x < nx; x++) if (outMask[row + x] === 0) { outMask[row + x] = 255; added++; }
      }
    }
  } else if (scenarioId === 'alpine-rain-on-snow') {
    for (let y = 0; y < ny; y++) {
      const v = y * invY;
      for (let x = 0; x < nx; x++) {
        const u = x * invX;
        const centerV = 0.5 + 0.04 * Math.sin(u * Math.PI * 2);
        if (Math.abs(v - centerV) < 0.045 + 0.035 * smoothstep(0.65, 1.0, u)) {
          const i = y * nx + x;
          if (outMask[i] === 0) { outMask[i] = 255; added++; }
        }
      }
    }
  }
  return added;
}

/** Marks cells carved with the editor `carve_river` brush into the persisted Worker channel mask. */
export function markCarvedChannelCells(
  mask: Uint8Array, nx: number, ny: number, cx: number, cy: number, radiusCells: number,
): number {
  const r = Math.max(0.5, radiusCells);
  const r2 = r * r;
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(nx - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(ny - 1, Math.ceil(cy + r));
  let added = 0;
  for (let y = y0; y <= y1; y++) {
    const dy = y - cy; const row = y * nx;
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      if (dx * dx + dy * dy <= r2 && mask[row + x] === 0) { mask[row + x] = 255; added++; }
    }
  }
  return added;
}

/** O(n) D8 steepest-descent flow-accumulation fallback (Kahn topological sort on strict-descent DAG). */
export function computeD8FlowAccumulationMask(
  z: Float32Array, nx: number, ny: number, outMask: Uint8Array,
): number {
  const n = nx * ny;
  if (n === 0 || z.length < n || outMask.length < n) return 0;
  const receiver = new Int32Array(n).fill(-1);
  const inDeg = new Int32Array(n);
  for (let y = 0; y < ny; y++) {
    const row = y * nx;
    for (let x = 0; x < nx; x++) {
      const idx = row + x; const z0 = z[idx]!;
      let bestSlope = 0; let bestNb = -1;
      for (let k = 0; k < 8; k++) {
        const nx2 = x + D8_DX[k]!; const ny2 = y + D8_DY[k]!;
        if (nx2 < 0 || nx2 >= nx || ny2 < 0 || ny2 >= ny) continue;
        const nb = ny2 * nx + nx2;
        const slope = (z0 - z[nb]!) * D8_INV[k]!;
        if (slope > bestSlope) { bestSlope = slope; bestNb = nb; }
      }
      if (bestNb !== -1) { receiver[idx] = bestNb; inDeg[bestNb] = inDeg[bestNb]! + 1; }
    }
  }

  const acc = new Int32Array(n).fill(1);
  const queue = new Int32Array(n);
  let qHead = 0; let qTail = 0;
  for (let i = 0; i < n; i++) if (inDeg[i] === 0) queue[qTail++] = i;
  let maxAcc = 1;
  while (qHead < qTail) {
    const u = queue[qHead++]!; const a = acc[u]!;
    if (a > maxAcc) maxAcc = a;
    const v = receiver[u]!;
    if (v !== -1) {
      acc[v] = acc[v]! + a;
      if ((inDeg[v] = inDeg[v]! - 1) === 0) queue[qTail++] = v;
    }
  }
  const baseThresh = Math.max(12, Math.round(n * 0.004));
  const threshold = maxAcc >= baseThresh ? baseThresh : maxAcc >= 6 ? Math.max(6, Math.round(maxAcc * 0.5)) : Infinity;
  if (!Number.isFinite(threshold)) return 0;

  let count = 0;
  for (let i = 0; i < n; i++) if (acc[i]! >= threshold) { outMask[i] = 255; count++; }
  for (let y = 0; y < ny; y++) {
    const row = y * nx;
    for (let x = 0; x < nx; x++) {
      const idx = row + x;
      if (outMask[idx] !== 255) continue;
      const zc = z[idx]!;
      for (let k = 0; k < 8; k++) {
        const nx2 = x + D8_DX[k]!; const ny2 = y + D8_DY[k]!;
        if (nx2 < 0 || nx2 >= nx || ny2 < 0 || ny2 >= ny) continue;
        const nb = ny2 * nx + nx2;
        if (outMask[nb] === 0 && z[nb]! <= zc + 0.35) { outMask[nb] = 128; count++; }
      }
    }
  }
  for (let i = 0; i < n; i++) if (outMask[i] === 128) outMask[i] = 255;
  return count;
}

/**
 * O(n) 8-connected BFS expanding an existing channel mask into contiguous t = 0 wet bank cells
 * (h > fringeDepthM), preventing shallow river edges from being misclassified as "Ponded rain" (P2-2).
 */
export function expandConnectedWetFringe(
  h: Float32Array,
  nx: number,
  ny: number,
  mask: Uint8Array,
  fringeDepthM: number = WORKER_CHANNEL_FRINGE_DEPTH_M,
): number {
  const n = nx * ny;
  if (n === 0 || h.length < n || mask.length < n) return 0;
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i]! > 0) queue[tail++] = i;
  }
  if (tail === 0) return 0;
  let added = 0;
  while (head < tail) {
    const idx = queue[head++]!;
    const x = idx % nx;
    const y = (idx / nx) | 0;
    for (let k = 0; k < 8; k++) {
      const nx2 = x + D8_DX[k]!;
      const ny2 = y + D8_DY[k]!;
      if (nx2 < 0 || nx2 >= nx || ny2 < 0 || ny2 >= ny) continue;
      const nb = ny2 * nx + nx2;
      if (mask[nb] !== 0) continue;
      const hNb = h[nb]!;
      if (Number.isFinite(hNb) && hNb > fringeDepthM) {
        mask[nb] = 255;
        queue[tail++] = nb;
        added++;
      }
    }
  }
  return added;
}

/** Builds initial R8 channel mask: (h > 5 cm U preset thalweg U connected wet fringe > 1 mm), or D8 fallback. */
export function buildInitialChannelMask(arena: SimStateArena, scenarioId?: string): Uint8Array {
  const mask = new Uint8Array(arena.cellCount);
  let count = 0;
  for (let i = 0; i < arena.cellCount; i++) {
    const h = arena.h[i]!;
    if (Number.isFinite(h) && h > WORKER_CHANNEL_DEPTH_THRESHOLD_M) { mask[i] = 255; count++; }
  }
  count += markPresetThalwegCells(scenarioId, arena.config.nx, arena.config.ny, mask);
  if (count === 0) count += computeD8FlowAccumulationMask(arena.z, arena.config.nx, arena.config.ny, mask);
  if (count > 0) expandConnectedWetFringe(arena.h, arena.config.nx, arena.config.ny, mask);
  return mask;
}

/** Packs a fresh Transferable one-shot channelMask buffer (only called on terrainRevision change). */
export function packChannelMask(
  arena: SimStateArena, persistedMask?: Uint8Array | null, scenarioId?: string,
): Uint8Array {
  if (persistedMask && persistedMask.length === arena.cellCount) {
    const copy = new Uint8Array(persistedMask);
    for (let i = 0; i < copy.length; i++) if (copy[i]! > 0) return copy;
    computeD8FlowAccumulationMask(arena.z, arena.config.nx, arena.config.ny, copy);
    return copy;
  }
  return buildInitialChannelMask(arena, scenarioId);
}

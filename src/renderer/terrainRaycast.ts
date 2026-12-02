import { type TerrainChunkBounds } from './terrainChunks';
import {
  sampleElevationBilinear,
  worldXZToCell,
  type TerrainGridMetrics,
} from './terrainMath';

export interface TerrainRaycastHit {
  readonly cell: [number, number];
  readonly point: [number, number, number];
  readonly distance: number;
}

/** Slab-method ray vs. axis-aligned bounding box intersection returning [tEnter, tExit] or null. */
export function intersectRayAabb(
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): [number, number] | null {
  let tMin = 0;
  let tMax = Infinity;
  const mins = [minX, minY, minZ];
  const maxs = [maxX, maxY, maxZ];

  for (let axis = 0; axis < 3; axis++) {
    const o = origin[axis]!;
    const d = dir[axis]!;
    const bMin = mins[axis]!;
    const bMax = maxs[axis]!;
    if (Math.abs(d) < 1e-10) {
      if (o < bMin || o > bMax) return null;
      continue;
    }
    const invD = 1 / d;
    let t1 = (bMin - o) * invD;
    let t2 = (bMax - o) * invD;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }
  return tMax >= 0 ? [tMin, tMax] : null;
}

function refineHeightfieldHit(
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  tLow: number,
  tHigh: number,
): number {
  let lo = tLow;
  let hi = tHigh;
  for (let iter = 0; iter < 10; iter++) {
    const mid = 0.5 * (lo + hi);
    const wx = origin[0] + dir[0] * mid;
    const wy = origin[1] + dir[1] * mid;
    const wz = origin[2] + dir[2] * mid;
    const terrainY = sampleElevationBilinear(elevation, metrics, wx, wz);
    if (wy <= terrainY) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/**
 * Exact analytical ray-vs-heightfield intersection accelerated by chunk AABBs.
 * Independent of GPU LOD level and 100% deterministic in headless Node tests.
 */
export function raycastHeightfieldCell(
  origin: readonly [number, number, number],
  direction: readonly [number, number, number],
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  chunks: readonly TerrainChunkBounds[],
): TerrainRaycastHit | null {
  const dirLen = Math.hypot(direction[0], direction[1], direction[2]);
  if (!Number.isFinite(dirLen) || dirLen < 1e-10 || chunks.length === 0) return null;
  const dir: [number, number, number] = [
    direction[0] / dirLen,
    direction[1] / dirLen,
    direction[2] / dirLen,
  ];

  // Collect candidate chunks intersected by the ray, sorted front-to-back by tEnter
  const candidates: Array<{ tEnter: number; tExit: number }> = [];
  const padY = 1e-3;
  for (const chunk of chunks) {
    const hit = intersectRayAabb(
      origin,
      dir,
      chunk.minX - metrics.dx * 0.5,
      chunk.minY - padY,
      chunk.minZ - metrics.dx * 0.5,
      chunk.maxX + metrics.dx * 0.5,
      chunk.maxY + padY,
      chunk.maxZ + metrics.dx * 0.5,
    );
    if (hit) {
      candidates.push({ tEnter: hit[0], tExit: hit[1] });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.tEnter - b.tEnter);

  const stepT = Math.max(0.05, metrics.dx * 0.45);
  for (const span of candidates) {
    let tPrev = span.tEnter;
    const x0 = origin[0] + dir[0] * tPrev;
    const y0 = origin[1] + dir[1] * tPrev;
    const z0 = origin[2] + dir[2] * tPrev;
    let diffPrev = y0 - sampleElevationBilinear(elevation, metrics, x0, z0);

    if (diffPrev <= 0) {
      const cell = worldXZToCell(metrics, x0, z0);
      if (cell) {
        return {
          cell,
          point: [x0, y0 - diffPrev, z0],
          distance: tPrev,
        };
      }
    }

    let t = tPrev;
    while (t < span.tExit) {
      t = Math.min(span.tExit, t + stepT);
      const wx = origin[0] + dir[0] * t;
      const wy = origin[1] + dir[1] * t;
      const wz = origin[2] + dir[2] * t;
      const terrainY = sampleElevationBilinear(elevation, metrics, wx, wz);
      const diff = wy - terrainY;

      if (diff <= 0 && diffPrev >= 0) {
        const tHit = refineHeightfieldHit(origin, dir, elevation, metrics, tPrev, t);
        const hx = origin[0] + dir[0] * tHit;
        const hz = origin[2] + dir[2] * tHit;
        const hy = sampleElevationBilinear(elevation, metrics, hx, hz);
        const cell = worldXZToCell(metrics, hx, hz);
        if (cell) {
          return {
            cell,
            point: [hx, hy, hz],
            distance: tHit,
          };
        }
      }
      tPrev = t;
      diffPrev = diff;
    }
  }
  return null;
}
